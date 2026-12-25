// ================= SOUND SYSTEM TEST =================
// Offline (no server). Transpiles the REAL frontend/lib/sound.ts, runs it against a
// mocked Web Audio API + browser globals, and verifies:
//   1. Autoplay policy: nothing plays before the first user gesture; the gesture
//      unlocks + resumes the AudioContext.
//   2. Every sound effect schedules without throwing.
//   3. Dedupe: the same logical event (ack + broadcast, replay) plays once.
//   4. Mute, separate SFX / music volume, clamping and persistence.
//   5. Music starts/stops with room state, mute and music volume.
//   6. React subscribers are notified of settings changes.
//   7. page.tsx wires every required game event to a sound (and old API is gone).
//
// Run: node backend/test-sound-system.js

const fs = require('fs');
const path = require('path');

let total = 0;
let failed = 0;
function check(name, pass, detail = '') {
  total++;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
}

const frontendDir = path.resolve(__dirname, '..', 'frontend');
const ts = require(path.join(frontendDir, 'node_modules', 'typescript'));

// ---------------------------------------------------------------------------
// Mock browser + Web Audio
// ---------------------------------------------------------------------------
const stats = { contexts: 0, oscillators: 0, noiseSources: 0, resumes: 0 };
const param = () => ({
  value: 0,
  setValueAtTime() {},
  linearRampToValueAtTime() {},
  exponentialRampToValueAtTime() {},
  setTargetAtTime() {},
  cancelScheduledValues() {},
});
const node = (extra = {}) => ({ connect() {}, disconnect() {}, ...extra });

class MockAudioContext {
  constructor() {
    stats.contexts++;
    this.state = 'suspended';
    this.currentTime = 0;
    this.sampleRate = 48000;
    this.destination = node();
  }
  resume() {
    stats.resumes++;
    this.state = 'running';
    return Promise.resolve();
  }
  createGain() { return node({ gain: param() }); }
  createDynamicsCompressor() {
    return node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
  }
  createOscillator() {
    stats.oscillators++;
    return node({ type: 'sine', frequency: param(), detune: param(), start() {}, stop() {} });
  }
  createBiquadFilter() { return node({ type: 'lowpass', frequency: param(), Q: param() }); }
  createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len) }; }
  createBufferSource() {
    stats.noiseSources++;
    return node({ buffer: null, start() {}, stop() {} });
  }
}

function makeEnv(initialStorage = {}) {
  const store = { ...initialStorage };
  const listeners = {};
  const win = {
    AudioContext: MockAudioContext,
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener: (type, fn) => {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
  };
  return { win, store, listeners };
}

const hookState = { subscribe: null };
const reactStub = {
  useSyncExternalStore: (subscribe, getSnapshot) => {
    hookState.subscribe = subscribe;
    return getSnapshot();
  },
};

function loadSound(env) {
  const src = fs.readFileSync(path.join(frontendDir, 'lib', 'sound.ts'), 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => {
    if (id === 'react') return reactStub;
    throw new Error(`unexpected require ${id}`);
  };
  new Function('require', 'module', 'exports', 'window', js)(req, mod, mod.exports, env.win);
  return mod.exports;
}

// Controllable clock for dedupe-window tests.
const realNow = Date.now;
let fakeNow = 1_000_000;
Date.now = () => fakeNow;

(async () => {
  console.log('\n=== SOUND SYSTEM TEST ===\n');

  // -------------------------------------------------------------------------
  console.log('--- 1. Autoplay policy ---');
  const env = makeEnv();
  const snd = loadSound(env);
  check('nothing plays before the first user gesture', snd.playSfx('click') === false);
  check('no AudioContext is created before a gesture', stats.contexts === 0);

  snd.installAudioUnlock();
  check('unlock listeners installed for pointer/key/touch/click',
    ['pointerdown', 'keydown', 'touchstart', 'click'].every((e) => (env.listeners[e] || []).length === 1));
  env.listeners.pointerdown[0]();
  check('first gesture creates + resumes the AudioContext', stats.contexts === 1 && stats.resumes >= 1);
  check('audio is unlocked after the gesture', snd.isAudioUnlocked() === true);
  check('unlock listeners are removed once audio is running',
    ['pointerdown', 'keydown', 'touchstart', 'click'].every((e) => (env.listeners[e] || []).length === 0));
  fakeNow += 5000;
  check('sounds play after unlock', snd.playSfx('click') === true);

  // -------------------------------------------------------------------------
  console.log('\n--- 2. Every sound effect schedules without throwing ---');
  const names = snd.ALL_SFX;
  check('all 35 effects are registered', names.length === 35, `count=${names.length}`);
  let allOk = true;
  const failedNames = [];
  for (const n of names) {
    fakeNow += 5000;
    let ok = false;
    try { ok = snd.playSfx(n, { key: `all:${n}`, stepIndex: 3 }); } catch { ok = false; }
    if (!ok) { allOk = false; failedNames.push(n); }
  }
  check('each effect plays', allOk, failedNames.join(', '));
  check('effects actually generated audio nodes', stats.oscillators > 40 && stats.noiseSources > 5,
    `osc=${stats.oscillators} noise=${stats.noiseSources}`);
  check('required gameplay sounds exist',
    ['diceRoll', 'diceLand', 'step', 'buy', 'receive', 'pay', 'tax', 'cardDraw', 'auctionStart', 'bid',
      'build', 'sell', 'mortgage', 'unmortgage', 'tradeOffer', 'tradeDone', 'jail', 'release',
      'bankrupt', 'victory', 'gameOver', 'click', 'notify', 'turnYou', 'newGame', 'join', 'gameStart']
      .every((n) => names.includes(n)));

  // -------------------------------------------------------------------------
  console.log('\n--- 3. Duplicate suppression ---');
  fakeNow += 10000;
  check('first event plays', snd.playSfx('pay', { key: 'rent:7:1' }) === true);
  check('same event again (ack + broadcast) is dropped', snd.playSfx('pay', { key: 'rent:7:1' }) === false);
  check('a different event plays', snd.playSfx('pay', { key: 'rent:9:1' }) === true);
  check('same key on a different sound plays', snd.playSfx('receive', { key: 'rent:7:1' }) === true);
  fakeNow += snd.DEDUPE_WINDOW_MS + 10;
  check('the same event may play again after the dedupe window', snd.playSfx('pay', { key: 'rent:7:1' }) === true);
  fakeNow += 10000;
  check('keyless sound plays', snd.playSfx('diceRoll') === true);
  check('keyless repeat inside the cooldown is dropped', snd.playSfx('diceRoll') === false);
  check('token steps are never throttled',
    snd.playSfx('step', { stepIndex: 0 }) && snd.playSfx('step', { stepIndex: 1 }) && snd.playSfx('step', { stepIndex: 2 }));

  // -------------------------------------------------------------------------
  console.log('\n--- 4. Mute, volume, persistence ---');
  fakeNow += 10000;
  let changes = 0;
  const hook = snd.useSoundSettings();
  check('hook returns settings', hook && typeof hook.sfxVolume === 'number');
  const unsub = hookState.subscribe(() => { changes++; });
  snd.setSoundSettings({ muted: true });
  check('subscribers are notified of changes', changes === 1);
  check('muted: no effects play', snd.playSfx('buy', { key: 'm1' }) === false);
  check('mute persisted', JSON.parse(env.store.monopoly_sound_settings_v1).muted === true);
  snd.setSoundSettings({ muted: false });
  fakeNow += 10000;
  check('unmuted: effects play again', snd.playSfx('buy', { key: 'm2' }) === true);
  snd.setSoundSettings({ sfxVolume: 0 });
  check('SFX volume 0: no effects', snd.playSfx('buy', { key: 'm3' }) === false);
  snd.setSoundSettings({ sfxVolume: 1.7 });
  check('volume is clamped to 1', snd.getSoundSettings().sfxVolume === 1);
  snd.setSoundSettings({ musicVolume: -3 });
  check('volume is clamped to 0', snd.getSoundSettings().musicVolume === 0);
  snd.setSoundSettings({ sfxVolume: 0.5, musicVolume: 0.4 });
  const saved = JSON.parse(env.store.monopoly_sound_settings_v1);
  check('SFX and music volumes are independent and persisted', saved.sfxVolume === 0.5 && saved.musicVolume === 0.4);
  unsub();

  const env2 = makeEnv({ monopoly_sound_settings_v1: JSON.stringify({ muted: true, sfxVolume: 0.3, musicVolume: 0.1 }) });
  const snd2 = loadSound(env2);
  const loaded = snd2.getSoundSettings();
  check('settings restore from localStorage', loaded.muted === true && loaded.sfxVolume === 0.3 && loaded.musicVolume === 0.1);
  const env3 = makeEnv({ monopoly_sound_enabled: 'false' });
  check('legacy mute preference is migrated', loadSound(env3).getSoundSettings().muted === true);
  const env4 = makeEnv({ monopoly_sound_settings_v1: '{not json' });
  check('corrupt storage falls back to defaults', loadSound(env4).getSoundSettings().sfxVolume === 0.7);

  // -------------------------------------------------------------------------
  console.log('\n--- 5. Background music ---');
  snd.setSoundSettings({ muted: false, musicVolume: 0.4 });
  check('music is off until a room is active', snd.isMusicRunning() === false);
  snd.setMusicActive(true);
  check('music starts when in a room (after unlock)', snd.isMusicRunning() === true);
  snd.setSoundSettings({ muted: true });
  check('mute stops music', snd.isMusicRunning() === false);
  snd.setSoundSettings({ muted: false });
  check('unmute resumes music', snd.isMusicRunning() === true);
  snd.setSoundSettings({ musicVolume: 0 });
  check('music volume 0 stops music', snd.isMusicRunning() === false);
  snd.setSoundSettings({ musicVolume: 0.3 });
  check('music volume independent of SFX volume (SFX 0.5 still plays)',
    snd.isMusicRunning() === true && snd.getSoundSettings().sfxVolume === 0.5);
  snd.setMusicActive(false);
  check('leaving the room stops music', snd.isMusicRunning() === false);

  const env5 = makeEnv();
  const snd5 = loadSound(env5);
  snd5.setMusicActive(true);
  check('music never starts before the first gesture', snd5.isMusicRunning() === false);

  // -------------------------------------------------------------------------
  console.log('\n--- 6. Game event wiring in page.tsx ---');
  const page = fs.readFileSync(path.join(frontendDir, 'app', 'page.tsx'), 'utf8');
  const sfxEvents = {
    'property:bought': 'buy', 'house:upgraded': 'build', 'house:sold': 'sell', 'property:sold': 'sell',
    'property:mortgaged': 'mortgage', 'property:unmortgaged': 'unmortgage', 'rent:paid': 'receive',
    'club:paid': 'pay', 'tax:paid': 'tax', 'rest-house:resolved': 'receive', 'card:drawn': 'cardDraw',
    'card:details': 'cardDraw', 'auction:start': 'auctionStart', 'auction:bid': 'bid', 'auction:end': 'auctionWin',
    'trade:created': 'tradeOffer', 'trade:accepted': 'tradeDone', 'trade:rejected': 'tradeDecline',
    'jail:bail-paid': 'release', 'jail:card-used': 'release', 'player:bankrupt': 'bankrupt',
    'game:over': 'victory', 'game:started': 'gameStart', 'room:joined': 'join', 'room:peer-joined': 'join',
    'room:error': 'error', 'chat:message': 'chat', 'turn:changed': 'turnYou',
  };
  const soundBlock = page.slice(page.indexOf('SOUND EFFECTS: synchronised'), page.indexOf('newSocket.on("connect", handleConnect)'));
  check('sound block exists in the socket effect', soundBlock.length > 500);
  for (const [evt, sfx] of Object.entries(sfxEvents)) {
    check(`event ${evt} -> ${sfx}`, soundBlock.includes(`newSocket.on("${evt}"`) && soundBlock.includes(`"${sfx}"`) ||
      (evt === 'card:drawn' || evt === 'card:details') && soundBlock.includes(`newSocket.on("${evt}", onCard)`));
  }
  for (const evt of ['property:bought', 'house:upgraded', 'trade:created', 'trade:accepted', 'trade:rejected',
    'jail:pay-bail', 'jail:use-card', 'club:pay', 'tax:pay', 'rest-house:resolve', 'rent:paid',
    'auction:start', 'auction:bid']) {
    check(`actor hears own successful ${evt} (ack)`, soundBlock.includes(`"${evt}":`));
  }
  check('every broadcast sound carries a dedupe key', !/playSfx\("(buy|build|sell|mortgage|unmortgage|bid|auctionStart|tradeDone|bankrupt)"\)/.test(soundBlock));
  check('turn sound only fires when the active player changes', soundBlock.includes('id === lastSoundTurn'));
  check('wrapped emit still runs the original ack',
    soundBlock.includes('if (userAck) userAck(res)') && soundBlock.includes('catch {'));
  check('dice roll + land sounds', page.includes('playSfx("diceRoll")') && page.includes('playSfx("diceLand")'));
  check('movement step + landing sounds', page.includes('playSfx("step", { stepIndex: stepIndex++ })') && page.includes('playSfx("land")'));
  check('jail entry/exit derived from authoritative player state',
    page.includes('playSfx("jail", { key: `jail:${p.id}` })') && page.includes('jailSoundArmedAtRef'));
  check('new game sound', page.includes('playSfx("newGame")'));
  check('button click sound with audio unlock', page.includes('installAudioUnlock()') && page.includes('playSfx("click")'));
  check('music follows room state', page.includes('setMusicActive(Boolean(roomId) && hasEnteredGame)'));
  check('Settings has separate SFX + music sliders and mute',
    page.includes('id: "sfx"') && page.includes('id: "music"') && page.includes('musicVolume') && page.includes('toggleSound'));
  check('old single-flag sound API is gone',
    !page.includes('playDiceRollSound') && !page.includes('soundEnabledRef') && !page.includes('playPlayerStepSound'));

  console.log(`\n${total - failed}/${total} checks passed\n`);
  Date.now = realNow;
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  Date.now = realNow;
  console.error('TEST ERROR:', err && err.stack);
  process.exit(2);
});
