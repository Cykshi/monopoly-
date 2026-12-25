// Monopoly sound system — procedural Web Audio (no audio files to download).
//
// Layout:
//   - Settings   : mute + separate SFX / music volume, persisted in localStorage,
//                  observable from React through `useSoundSettings()`.
//   - Autoplay   : nothing is created or played until the first user gesture
//                  (`installAudioUnlock()`), as browsers require.
//   - Dedupe     : `playSfx(name, { key })` drops the same logical event if it is
//                  seen again within DEDUPE_WINDOW_MS, so a socket event that
//                  reaches a client twice (ack + broadcast, reconnect replay)
//                  only sounds once. Without a key, a short per-sound cooldown
//                  stops accidental machine-gunning.
//   - Non-blocking: every effect is scheduled on the audio clock and wrapped in
//                  try/catch, so audio can never throw into or delay gameplay.
//   - Music      : a quiet procedural ambient pad loop on its own volume bus.

import { useSyncExternalStore } from "react";

export type SfxName =
  | "click"
  | "diceRoll"
  | "diceLand"
  | "step"
  | "land"
  | "buy"
  | "receive"
  | "pay"
  | "tax"
  | "cardDraw"
  | "cardGood"
  | "cardBad"
  | "auctionStart"
  | "bid"
  | "auctionWin"
  | "build"
  | "sell"
  | "mortgage"
  | "unmortgage"
  | "tradeOffer"
  | "tradeDone"
  | "tradeDecline"
  | "jail"
  | "release"
  | "bankrupt"
  | "victory"
  | "gameOver"
  | "notify"
  | "error"
  | "turnYou"
  | "turnOther"
  | "newGame"
  | "join"
  | "gameStart"
  | "chat";

export const ALL_SFX: SfxName[] = [
  "click", "diceRoll", "diceLand", "step", "land", "buy", "receive", "pay", "tax",
  "cardDraw", "cardGood", "cardBad", "auctionStart", "bid", "auctionWin", "build",
  "sell", "mortgage", "unmortgage", "tradeOffer", "tradeDone", "tradeDecline",
  "jail", "release", "bankrupt", "victory", "gameOver", "notify", "error",
  "turnYou", "turnOther", "newGame", "join", "gameStart", "chat",
];

export interface SoundSettings {
  muted: boolean;
  sfxVolume: number; // 0..1
  musicVolume: number; // 0..1
}

export interface PlayOptions {
  /** Logical event identity; the same key within the dedupe window plays once. */
  key?: string;
  /** Step index for the token hop (rising pitch across a walk). */
  stepIndex?: number;
  /** Extra gain multiplier (0..1) for secondary/ambient cues. */
  soft?: number;
}

const STORAGE_KEY = "monopoly_sound_settings_v1";
const LEGACY_KEY = "monopoly_sound_enabled";
export const DEDUPE_WINDOW_MS = 1500;
const DEFAULT_SETTINGS: SoundSettings = { muted: false, sfxVolume: 0.7, musicVolume: 0.25 };

// Minimum gap between two plays of the same sound when no key is supplied.
const MIN_GAP_MS: Partial<Record<SfxName, number>> = {
  step: 0,
  click: 40,
  diceRoll: 400,
  diceLand: 250,
  bid: 120,
  chat: 250,
  notify: 250,
};
const DEFAULT_MIN_GAP_MS = 90;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let settings: SoundSettings = { ...DEFAULT_SETTINGS };
let settingsLoaded = false;
const listeners = new Set<() => void>();

let ctx: AudioContext | null = null;
let sfxBus: GainNode | null = null;
let musicBus: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let unlocked = false;
let unlockInstalled = false;
let musicActive = false;

const lastPlayed = new Map<string, number>();
const playLog: Array<{ name: SfxName; t: number }> = [];

function clamp01(n: unknown, fallback: number): number {
  const v = typeof n === "number" && Number.isFinite(n) ? n : fallback;
  return Math.min(1, Math.max(0, v));
}

function loadSettings(): void {
  if (settingsLoaded || typeof window === "undefined") return;
  settingsLoaded = true;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<SoundSettings>;
      settings = {
        muted: Boolean(p.muted),
        sfxVolume: clamp01(p.sfxVolume, DEFAULT_SETTINGS.sfxVolume),
        musicVolume: clamp01(p.musicVolume, DEFAULT_SETTINGS.musicVolume),
      };
    } else if (window.localStorage.getItem(LEGACY_KEY) === "false") {
      settings = { ...DEFAULT_SETTINGS, muted: true };
    }
  } catch {
    // storage unavailable / corrupt: keep defaults
  }
}

function persistSettings(): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

function emitChange(): void {
  listeners.forEach((l) => {
    try {
      l();
    } catch {
      // a bad listener must not break audio
    }
  });
}

// ---------------------------------------------------------------------------
// Public settings API
// ---------------------------------------------------------------------------
export function getSoundSettings(): SoundSettings {
  loadSettings();
  return settings;
}

export function setSoundSettings(patch: Partial<SoundSettings>): void {
  loadSettings();
  settings = {
    muted: patch.muted !== undefined ? Boolean(patch.muted) : settings.muted,
    sfxVolume: patch.sfxVolume !== undefined ? clamp01(patch.sfxVolume, settings.sfxVolume) : settings.sfxVolume,
    musicVolume:
      patch.musicVolume !== undefined ? clamp01(patch.musicVolume, settings.musicVolume) : settings.musicVolume,
  };
  persistSettings();
  applyVolumes();
  syncMusic();
  emitChange();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSoundSettings(): SoundSettings {
  return useSyncExternalStore(subscribe, getSoundSettings, () => DEFAULT_SETTINGS);
}

// ---------------------------------------------------------------------------
// Audio graph + autoplay handling
// ---------------------------------------------------------------------------
function ensureGraph(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (ctx) return ctx;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 24;
    comp.ratio.value = 6;
    comp.attack.value = 0.003;
    comp.release.value = 0.2;
    comp.connect(ctx.destination);
    sfxBus = ctx.createGain();
    musicBus = ctx.createGain();
    sfxBus.connect(comp);
    musicBus.connect(comp);
    applyVolumes();
  } catch {
    ctx = null;
    sfxBus = null;
    musicBus = null;
  }
  return ctx;
}

function applyVolumes(): void {
  if (!ctx || !sfxBus || !musicBus) return;
  const now = ctx.currentTime;
  // Perceptual (squared) curve so the slider feels even; SFX capped below clipping.
  const sfx = settings.muted ? 0 : Math.pow(settings.sfxVolume, 2) * 0.9;
  const music = settings.muted ? 0 : Math.pow(settings.musicVolume, 2) * 0.35;
  sfxBus.gain.setTargetAtTime(sfx, now, 0.015);
  musicBus.gain.setTargetAtTime(music, now, 0.05);
}

/** Resume the context + mark audio usable. Must run inside a user gesture. */
export function unlockAudio(): boolean {
  const c = ensureGraph();
  if (!c) return false;
  if (c.state === "suspended") {
    c.resume().catch(() => {
      // still blocked; the next gesture will retry
    });
  }
  unlocked = true;
  syncMusic();
  return true;
}

export function isAudioUnlocked(): boolean {
  return unlocked;
}

/** Enable audio after the player's first interaction (autoplay policy). */
export function installAudioUnlock(): () => void {
  if (typeof window === "undefined" || unlockInstalled) return () => undefined;
  unlockInstalled = true;
  const events: Array<keyof WindowEventMap> = ["pointerdown", "keydown", "touchstart", "click"];
  const handler = () => {
    if (unlockAudio() && ctx && ctx.state === "running") {
      events.forEach((e) => window.removeEventListener(e, handler, true));
      unlockInstalled = false;
    }
  };
  events.forEach((e) => window.addEventListener(e, handler, { capture: true, passive: true }));
  return () => {
    events.forEach((e) => window.removeEventListener(e, handler, true));
    unlockInstalled = false;
  };
}

// ---------------------------------------------------------------------------
// Synthesis primitives
// ---------------------------------------------------------------------------
interface ToneSpec {
  f: number;
  f2?: number;
  t: number;
  d: number;
  type?: OscillatorType;
  g?: number;
  a?: number;
}

function tone(c: AudioContext, dest: AudioNode, s: ToneSpec): void {
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = s.type ?? "sine";
  o.frequency.setValueAtTime(s.f, s.t);
  if (s.f2) o.frequency.exponentialRampToValueAtTime(Math.max(20, s.f2), s.t + s.d);
  const peak = Math.max(0.0002, s.g ?? 0.15);
  g.gain.setValueAtTime(0.0001, s.t);
  g.gain.exponentialRampToValueAtTime(peak, s.t + (s.a ?? 0.006));
  g.gain.exponentialRampToValueAtTime(0.0001, s.t + s.d);
  o.connect(g);
  g.connect(dest);
  o.start(s.t);
  o.stop(s.t + s.d + 0.03);
}

interface NoiseSpec {
  t: number;
  d: number;
  f: number;
  f2?: number;
  q?: number;
  g?: number;
  type?: BiquadFilterType;
}

function getNoise(c: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === c.sampleRate) return noiseBuffer;
  const len = c.sampleRate;
  const buf = c.createBuffer(1, len, c.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  noiseBuffer = buf;
  return buf;
}

function noise(c: AudioContext, dest: AudioNode, s: NoiseSpec): void {
  const src = c.createBufferSource();
  src.buffer = getNoise(c);
  const filt = c.createBiquadFilter();
  filt.type = s.type ?? "bandpass";
  filt.frequency.setValueAtTime(s.f, s.t);
  if (s.f2) filt.frequency.exponentialRampToValueAtTime(Math.max(40, s.f2), s.t + s.d);
  filt.Q.value = s.q ?? 1.2;
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, s.t);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, s.g ?? 0.1), s.t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, s.t + s.d);
  src.connect(filt);
  filt.connect(g);
  g.connect(dest);
  src.start(s.t, Math.random() * 0.5);
  src.stop(s.t + s.d + 0.03);
}

// Musical helpers (equal temperament)
const N = {
  C4: 261.63, D4: 293.66, E4: 329.63, F4: 349.23, G4: 392.0, A4: 440.0, B4: 493.88,
  C5: 523.25, D5: 587.33, E5: 659.25, F5: 698.46, G5: 783.99, A5: 880.0, B5: 987.77,
  C6: 1046.5, E6: 1318.51, G6: 1567.98, C7: 2093.0,
};

// ---------------------------------------------------------------------------
// Effect definitions (each schedules on the audio clock at time t)
// ---------------------------------------------------------------------------
type Effect = (c: AudioContext, d: AudioNode, t: number, o: PlayOptions) => void;

const knock = (c: AudioContext, d: AudioNode, t: number, pitch = 220, g = 0.22) => {
  tone(c, d, { f: pitch, f2: pitch * 0.45, t, d: 0.09, type: "triangle", g });
  noise(c, d, { t, d: 0.05, f: 900, type: "lowpass", g: g * 0.8 });
};

const EFFECTS: Record<SfxName, Effect> = {
  click: (c, d, t) => tone(c, d, { f: 880, f2: 620, t, d: 0.05, g: 0.07 }),

  diceRoll: (c, d, t) => {
    [0, 0.045, 0.095, 0.155, 0.225, 0.305, 0.395].forEach((off, i, arr) => {
      const final = i >= arr.length - 2;
      noise(c, d, { t: t + off, d: 0.03, f: final ? 950 + i * 70 : 1400 + (i % 3) * 320, q: 2.6, g: final ? 0.16 : 0.22 });
      tone(c, d, { f: final ? 240 + i * 15 : 320 + (i % 4) * 55, f2: 120, t: t + off, d: 0.028, type: "triangle", g: final ? 0.08 : 0.06 });
    });
  },

  diceLand: (c, d, t) => {
    tone(c, d, { f: 170, f2: 70, t, d: 0.14, type: "triangle", g: 0.26 });
    noise(c, d, { t, d: 0.08, f: 600, type: "lowpass", g: 0.2 });
    tone(c, d, { f: 210, f2: 90, t: t + 0.07, d: 0.11, type: "triangle", g: 0.16 });
  },

  step: (c, d, t, o) => {
    const base = 420 + Math.min(o.stepIndex ?? 0, 10) * 26;
    tone(c, d, { f: base, f2: base * 1.28, t, d: 0.065, g: 0.12 });
  },

  land: (c, d, t) => tone(c, d, { f: 520, f2: 340, t, d: 0.1, type: "triangle", g: 0.13 }),

  buy: (c, d, t) => {
    noise(c, d, { t, d: 0.05, f: 5200, type: "highpass", g: 0.07 });
    [N.C6, N.E6, N.G6, N.C7].forEach((f, i) =>
      tone(c, d, { f, t: t + 0.04 + i * 0.055, d: 0.32, g: 0.11 - i * 0.012, a: 0.004 })
    );
  },

  receive: (c, d, t) => {
    tone(c, d, { f: 1319, t, d: 0.16, g: 0.1 });
    tone(c, d, { f: 1760, t: t + 0.07, d: 0.34, g: 0.11 });
    tone(c, d, { f: 2637, t: t + 0.07, d: 0.2, g: 0.04 });
  },

  pay: (c, d, t) => {
    tone(c, d, { f: 660, f2: 640, t, d: 0.13, type: "triangle", g: 0.12 });
    tone(c, d, { f: 440, f2: 420, t: t + 0.09, d: 0.2, type: "triangle", g: 0.12 });
  },

  tax: (c, d, t) => {
    tone(c, d, { f: 220, f2: 170, t, d: 0.2, type: "square", g: 0.045 });
    tone(c, d, { f: 330, f2: 250, t: t + 0.01, d: 0.18, type: "triangle", g: 0.09 });
    noise(c, d, { t, d: 0.12, f: 400, type: "lowpass", g: 0.1 });
  },

  cardDraw: (c, d, t) => {
    noise(c, d, { t, d: 0.16, f: 2200, f2: 5200, q: 0.8, g: 0.1 });
    tone(c, d, { f: 740, f2: 990, t: t + 0.12, d: 0.12, g: 0.06 });
  },

  cardGood: (c, d, t) =>
    [N.C5, N.E5, N.G5, N.C6].forEach((f, i) => tone(c, d, { f, t: t + i * 0.07, d: 0.28, type: "triangle", g: 0.1 })),

  cardBad: (c, d, t) =>
    [N.G4, N.E4, N.C4].forEach((f, i) => tone(c, d, { f, t: t + i * 0.1, d: 0.3, type: "triangle", g: 0.11 })),

  auctionStart: (c, d, t) => {
    knock(c, d, t, 260, 0.2);
    knock(c, d, t + 0.16, 260, 0.2);
    tone(c, d, { f: N.G5, t: t + 0.34, d: 0.3, g: 0.07 });
  },

  bid: (c, d, t) => {
    tone(c, d, { f: 1200, t, d: 0.06, g: 0.09 });
    tone(c, d, { f: 1600, t: t + 0.06, d: 0.09, g: 0.08 });
  },

  auctionWin: (c, d, t) => {
    knock(c, d, t, 240, 0.24);
    [N.E5, N.G5, N.C6].forEach((f, i) => tone(c, d, { f, t: t + 0.14 + i * 0.08, d: 0.4, g: 0.1 }));
  },

  build: (c, d, t) => {
    knock(c, d, t, 300, 0.2);
    knock(c, d, t + 0.12, 340, 0.2);
    tone(c, d, { f: N.E6, t: t + 0.26, d: 0.18, g: 0.06 });
  },

  sell: (c, d, t) => {
    knock(c, d, t, 280, 0.16);
    tone(c, d, { f: 1760, t: t + 0.1, d: 0.12, g: 0.09 });
    tone(c, d, { f: 2349, t: t + 0.17, d: 0.26, g: 0.08 });
  },

  mortgage: (c, d, t) => {
    tone(c, d, { f: 150, f2: 70, t, d: 0.22, type: "triangle", g: 0.22 });
    tone(c, d, { f: 392, f2: 262, t: t + 0.08, d: 0.3, type: "triangle", g: 0.1 });
  },

  unmortgage: (c, d, t) => {
    tone(c, d, { f: 262, f2: 392, t, d: 0.2, type: "triangle", g: 0.1 });
    tone(c, d, { f: N.C6, t: t + 0.15, d: 0.3, g: 0.09 });
  },

  tradeOffer: (c, d, t) => {
    tone(c, d, { f: 880, t, d: 0.14, g: 0.1 });
    tone(c, d, { f: 1175, t: t + 0.13, d: 0.26, g: 0.1 });
  },

  tradeDone: (c, d, t) =>
    [N.C5, N.E5, N.G5, N.C6].forEach((f, i) => tone(c, d, { f, t: t + i * 0.08, d: 0.34, g: 0.1 })),

  tradeDecline: (c, d, t) => {
    tone(c, d, { f: 392, t, d: 0.16, type: "triangle", g: 0.1 });
    tone(c, d, { f: 294, t: t + 0.14, d: 0.28, type: "triangle", g: 0.1 });
  },

  jail: (c, d, t) => {
    [0, 0.2].forEach((off) => {
      noise(c, d, { t: t + off, d: 0.35, f: 3400, q: 4, type: "highpass", g: 0.12 });
      tone(c, d, { f: 330, t: t + off, d: 0.5, g: 0.1 });
      tone(c, d, { f: 497, t: t + off, d: 0.45, g: 0.07 });
      tone(c, d, { f: 118, f2: 80, t: t + off, d: 0.18, type: "triangle", g: 0.2 });
    });
  },

  release: (c, d, t) => {
    noise(c, d, { t, d: 0.3, f: 800, f2: 5000, q: 0.9, g: 0.07 });
    [N.G5, N.C6, N.E6].forEach((f, i) => tone(c, d, { f, t: t + 0.12 + i * 0.07, d: 0.3, g: 0.09 }));
  },

  bankrupt: (c, d, t) =>
    [N.G4, N.F4, N.E4, N.C4].forEach((f, i) =>
      tone(c, d, { f, f2: f * 0.97, t: t + i * 0.22, d: i === 3 ? 0.7 : 0.25, type: "triangle", g: 0.13 })
    ),

  victory: (c, d, t) => {
    [N.C5, N.E5, N.G5, N.C6].forEach((f, i) => tone(c, d, { f, t: t + i * 0.12, d: 0.5, type: "triangle", g: 0.11 }));
    [N.C5, N.E5, N.G5, N.C6, N.E6].forEach((f) => tone(c, d, { f, t: t + 0.6, d: 1.2, g: 0.07 }));
  },

  gameOver: (c, d, t) =>
    [N.E5, N.C5, N.A4, N.F4].forEach((f, i) => tone(c, d, { f, t: t + i * 0.2, d: i === 3 ? 0.8 : 0.3, type: "triangle", g: 0.11 })),

  notify: (c, d, t) => tone(c, d, { f: 988, t, d: 0.2, g: 0.08 }),

  error: (c, d, t) => {
    tone(c, d, { f: 200, f2: 150, t, d: 0.18, type: "square", g: 0.04 });
    tone(c, d, { f: 160, f2: 120, t: t + 0.14, d: 0.22, type: "square", g: 0.04 });
  },

  turnYou: (c, d, t) => {
    tone(c, d, { f: N.E5, t, d: 0.16, g: 0.1 });
    tone(c, d, { f: N.A5, t: t + 0.12, d: 0.32, g: 0.1 });
  },

  turnOther: (c, d, t) => tone(c, d, { f: 520, f2: 480, t, d: 0.07, g: 0.04 }),

  newGame: (c, d, t) => {
    noise(c, d, { t, d: 0.4, f: 400, f2: 4000, q: 0.8, g: 0.06 });
    [N.C5, N.G5, N.C6].forEach((f, i) => tone(c, d, { f, t: t + 0.18 + i * 0.09, d: 0.4, g: 0.09 }));
  },

  join: (c, d, t) => {
    tone(c, d, { f: N.G5, t, d: 0.14, g: 0.09 });
    tone(c, d, { f: N.C6, t: t + 0.11, d: 0.28, g: 0.09 });
  },

  gameStart: (c, d, t) => {
    knock(c, d, t, 240, 0.2);
    [N.C5, N.E5, N.G5, N.C6].forEach((f, i) => tone(c, d, { f, t: t + 0.12 + i * 0.09, d: 0.45, type: "triangle", g: 0.1 }));
  },

  chat: (c, d, t) => tone(c, d, { f: 720, f2: 960, t, d: 0.07, g: 0.05 }),
};

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------
/**
 * Play a sound effect. Safe to call from anywhere: it is a no-op until the first
 * user gesture has unlocked audio, when muted, on the server, or if the browser
 * has no Web Audio — and it never throws.
 *
 * Returns true when a sound was actually scheduled.
 */
export function playSfx(name: SfxName, opts: PlayOptions = {}): boolean {
  try {
    loadSettings();
    if (typeof window === "undefined") return false;
    if (settings.muted || settings.sfxVolume <= 0) return false;
    if (!unlocked || !ctx || !sfxBus) return false;

    const now = Date.now();
    if (opts.key) {
      const k = `${name}:${opts.key}`;
      const prev = lastPlayed.get(k);
      if (prev !== undefined && now - prev < DEDUPE_WINDOW_MS) return false;
      lastPlayed.set(k, now);
      if (lastPlayed.size > 256) {
        for (const [key, ts] of lastPlayed) {
          if (now - ts > DEDUPE_WINDOW_MS) lastPlayed.delete(key);
        }
      }
    } else {
      const gap = MIN_GAP_MS[name] ?? DEFAULT_MIN_GAP_MS;
      const prev = lastPlayed.get(name);
      if (gap > 0 && prev !== undefined && now - prev < gap) return false;
      lastPlayed.set(name, now);
    }

    if (ctx.state === "suspended") {
      ctx.resume().catch(() => undefined);
    }
    let dest: AudioNode = sfxBus;
    if (opts.soft !== undefined && opts.soft < 1) {
      const g = ctx.createGain();
      g.gain.value = Math.max(0, opts.soft);
      g.connect(sfxBus);
      dest = g;
    }
    EFFECTS[name](ctx, dest, ctx.currentTime + 0.005, opts);

    playLog.push({ name, t: now });
    if (playLog.length > 200) playLog.shift();
    return true;
  } catch {
    return false;
  }
}

/** Diagnostics for tests / debugging: the most recent scheduled sounds. */
export function getSfxPlayLog(): ReadonlyArray<{ name: SfxName; t: number }> {
  return playLog;
}

export function __resetSoundForTests(): void {
  lastPlayed.clear();
  playLog.length = 0;
  ctx = null;
  sfxBus = null;
  musicBus = null;
  noiseBuffer = null;
  unlocked = false;
  unlockInstalled = false;
  musicActive = false;
  stopMusicInternal();
  settings = { ...DEFAULT_SETTINGS };
  settingsLoaded = false;
  listeners.clear();
}

// ---------------------------------------------------------------------------
// Ambient music (procedural pad loop on its own bus)
// ---------------------------------------------------------------------------
const CHORDS: number[][] = [
  [130.81, 196.0, 261.63, 329.63], // C
  [110.0, 164.81, 220.0, 261.63], // Am
  [87.31, 130.81, 174.61, 220.0], // F
  [98.0, 146.83, 196.0, 246.94], // G
];
const CHORD_MS = 6000;

let musicLayer: GainNode | null = null;
let musicTimer: ReturnType<typeof setTimeout> | null = null;
let musicRunning = false;

function scheduleChord(index: number): void {
  if (!musicRunning || !ctx || !musicLayer) return;
  try {
    const t = ctx.currentTime + 0.05;
    const dur = CHORD_MS / 1000 + 2;
    const chord = CHORDS[index % CHORDS.length];
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 900;
    lp.connect(musicLayer);
    chord.forEach((f, i) => {
      [-4, 4].forEach((detune) => {
        const o = ctx!.createOscillator();
        const g = ctx!.createGain();
        o.type = i % 2 ? "triangle" : "sine";
        o.frequency.value = f;
        o.detune.value = detune;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.05, t + 2.2);
        g.gain.linearRampToValueAtTime(0.0001, t + dur);
        o.connect(g);
        g.connect(lp);
        o.start(t);
        o.stop(t + dur + 0.05);
      });
    });
    // sparse, gentle bell on the chord's top note
    const bell = ctx.createOscillator();
    const bg = ctx.createGain();
    bell.type = "sine";
    bell.frequency.value = chord[3] * 4;
    bg.gain.setValueAtTime(0.0001, t + 1.2);
    bg.gain.exponentialRampToValueAtTime(0.025, t + 1.23);
    bg.gain.exponentialRampToValueAtTime(0.0001, t + 3.2);
    bell.connect(bg);
    bg.connect(musicLayer);
    bell.start(t + 1.2);
    bell.stop(t + 3.3);
  } catch {
    // never let music break gameplay
  }
  musicTimer = setTimeout(() => scheduleChord(index + 1), CHORD_MS);
}

function startMusicInternal(): void {
  if (musicRunning || !ctx || !musicBus) return;
  musicRunning = true;
  musicLayer = ctx.createGain();
  musicLayer.gain.setValueAtTime(0.0001, ctx.currentTime);
  musicLayer.gain.linearRampToValueAtTime(1, ctx.currentTime + 1.5);
  musicLayer.connect(musicBus);
  scheduleChord(0);
}

function stopMusicInternal(): void {
  if (musicTimer) {
    clearTimeout(musicTimer);
    musicTimer = null;
  }
  musicRunning = false;
  if (musicLayer && ctx) {
    try {
      const layer = musicLayer;
      layer.gain.cancelScheduledValues(ctx.currentTime);
      layer.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.2);
      setTimeout(() => {
        try {
          layer.disconnect();
        } catch {
          // already disconnected
        }
      }, 1500);
    } catch {
      // ignore
    }
  }
  musicLayer = null;
}

function syncMusic(): void {
  const shouldPlay = musicActive && unlocked && !settings.muted && settings.musicVolume > 0;
  if (shouldPlay) startMusicInternal();
  else if (musicRunning) stopMusicInternal();
}

/** Tell the sound system whether background music should be playing (e.g. in a room). */
export function setMusicActive(active: boolean): void {
  musicActive = active;
  syncMusic();
}

export function isMusicRunning(): boolean {
  return musicRunning;
}
