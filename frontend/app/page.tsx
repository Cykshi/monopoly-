"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";
import Flag from "react-world-flags";
import DiceScene from "@/app/dice";
import { computeRestoredState, type PlayerRestoreState, type RestoredRoomSettings } from "@/lib/restore-state";
import { computeIsMyTurn, computeTurnControls } from "@/lib/turn-state";
import {
  installAudioUnlock,
  playSfx,
  setMusicActive,
  setSoundSettings,
  useSoundSettings,
} from "@/lib/sound";
import {
  computePropertyModalPermissions,
  resolveCardEventForClient,
  shouldRunLocalLanding,
  type CardEventPayload,
  type PrivateCardModalState,
} from "@/lib/card-privacy";
import {
  computeStartGameControls,
  extractAuthoritativeStartState,
  type GameStartedPayload,
} from "@/lib/start-game";
import {
  computeJoinButtonState,
  resolveLandingSessionState,
} from "@/lib/invite-session";

interface Tile {
  id: number;
  name: string;
  type: string;
  countryCode?: string;
  price?: string;
  icon?: string;
  rent?: number;
  rents?: number[];
  houseCost?: number;
  hotelCost?: number;
}

interface Player {
  id: number;
  name: string;
  color: string;
  money: number;
  position: number;
  isCurrentPlayer?: boolean;
  mood?: "happy" | "flat";
  inJail?: boolean;
  jailTurns?: number;
  jailCards?: number;
  isBankrupt?: boolean;
  isResting?: boolean;
  // Set by the server on players it has actually created a seat for. Client-side
  // placeholder players (the DEFAULT_PLAYERS templates) never carry it, which is
  // how the lobby distinguishes "a real player" from "a seat nobody occupies" —
  // critical for the colour picker, so an empty seat's template colour isn't
  // mistaken for a colour someone already holds.
  hasSeat?: boolean;
  // True once this player finished the lobby entry step. Their NAME is locked
  // from then on (server-enforced via NAME_LOCKED); colour unlocks at game start.
  hasEntered?: boolean;
}

interface PlayerMovedEvent {
  playerId: number;
  position: number;
  money: number;
  inJail?: boolean;
  jailTurns?: number;
  consecutiveDoubles?: number;
  hasExtraTurn?: boolean;
}

interface RentPaidEvent {
  payerId: number;
  ownerId: number;
  tileId: number;
  payerMoney: number;
  ownerMoney: number;
  amount?: number;
  isBankrupt?: boolean;
  creditorId?: number;
  propertyOwnership?: Record<number, number>;
  propertyHouses?: Record<number, number>;
}

interface PlayersSwappedEvent {
  playerId: number;
  targetId: number;
  playerPosition: number;
  targetPosition: number;
}

type CardDrawnEvent = CardEventPayload;

interface PropertyBoughtEvent {
  tileId: number;
  playerId: number;
  // Price the buyer paid; the emit already sends it. Used by remote clients to
  // mirror the buyer's balance (they don't run the affordability check locally).
  price?: number;
}

interface HouseUpgradedEvent {
  tileId: number;
  houses: number;
  // Who built, and what it cost, so remote clients can mirror the deduction.
  playerId?: number;
  cost?: number;
}

interface PropertySaleEvent {
  tileId: number;
  playerId: number;
  houses: number;
  money: number;
  refund: number;
  ownerId?: null;
}

interface JailBailPaidEvent {
  playerId: number;
  bail: number;
  money: number;
  inJail: boolean;
  jailTurns: number;
}

interface TradeProposal {
  id: string;
  initiatorId: number;
  targetId: number;
  initiatorMoney: number;
  targetMoney: number;
  initiatorPropertyIds: number[];
  targetPropertyIds: number[];
  status: "pending" | "accepted" | "rejected" | "cancelled";
  createdAt: number;
  lastModifiedBy: number;
}

interface ChatMessage {
  id: string;
  senderId: number;
  senderName: string;
  senderColor: string;
  text: string;
  timestamp: string;
}

interface AuctionState {
  id: string;
  tileId: number;
  currentBid: number;
  highestBidderId: number | null;
  passedPlayerIds: number[];
  timeLeft: number;
}

// The rejoin payload type (PlayerRestoreState) and the pure mapping from it to
// client state both live in @/lib/restore-state so they can be unit-tested
// without React — see computeRestoredState there.

// Country flags are rendered by react-world-flags from the tile's countryCode;
// there is deliberately no emoji table here. (One used to exist as
// COUNTRY_FLAG_EMOJIS but nothing ever read it — the flag component handles
// every country code, including ones no emoji would have covered.)

// Dice/card randomness. These read Math.random(), which is impure, so they live
// at module scope rather than inside the component: a function DEFINED during
// render that calls an impure API makes the component impure to the lint rules,
// even when the function is only ever invoked from an event handler. Callers
// here are all handlers (a roll, a card draw), never render.
const rollD6 = () => Math.floor(Math.random() * 6) + 1;
const pickRandom = <T,>(items: T[]): T => items[Math.floor(Math.random() * items.length)];

const renderTileIconOrFlag = (tile: Tile, sizeClass = "w-[2.2vmin] h-[1.5vmin]") => {
  if (tile.countryCode) {
    return (
      <span className="inline-flex items-center justify-center shrink-0">
        <Flag code={tile.countryCode} className={`${sizeClass} object-cover rounded-[0.25vmin] shadow-sm`} />
      </span>
    );
  }
  return <span className="text-[1.6vmin] shrink-0">{tile.icon || "🏢"}</span>;
};

const BOARD_TILES: Tile[] = [
  { id: 0, name: "START", type: "corner", icon: "🏁" },
  { id: 1, name: "Dhaka", type: "bangladesh", countryCode: "BD", price: "$60", rent: 10, rents: [10, 30, 90, 270, 400, 550], houseCost: 50, hotelCost: 50 },
  { id: 2, name: "Normandy", type: "france", countryCode: "FR", price: "$100", rent: 20, rents: [20, 60, 180, 500, 700, 900], houseCost: 50, hotelCost: 50 },
  { id: 3, name: "TREASURE", type: "card", icon: "🎁" },
  { id: 4, name: "Bihar", type: "india", countryCode: "IN", price: "$140", rent: 30, rents: [30, 90, 270, 750, 925, 1100], houseCost: 100, hotelCost: 100 },
  { id: 5, name: "AIRPORT 1", type: "airport", icon: "✈️", price: "$160" },
  { id: 6, name: "Guangdong", type: "china", countryCode: "CN", price: "$180", rent: 40, rents: [40, 100, 300, 750, 925, 1100], houseCost: 100, hotelCost: 100 },
  { id: 7, name: "TAX", type: "tax", icon: "📉", price: "-$100" },
  { id: 8, name: "California", type: "america", countryCode: "US", price: "$220", rent: 50, rents: [50, 150, 450, 1000, 1200, 1400], houseCost: 150, hotelCost: 150 },
  { id: 9, name: "SOLAR", type: "electricity", icon: "☀️", price: "$240" },
  { id: 10, name: "JAIL", type: "corner", icon: "🔒" },
  { id: 11, name: "Scotland", type: "uk", countryCode: "GB", price: "$260", rent: 60, rents: [60, 180, 500, 1100, 1300, 1500], houseCost: 150, hotelCost: 150 },
  { id: 12, name: "Sindh", type: "pakistan", countryCode: "PK", price: "$260", rent: 60, rents: [60, 180, 500, 1100, 1300, 1500], houseCost: 150, hotelCost: 150 },
  { id: 13, name: "Osaka", type: "japan", countryCode: "JP", price: "$280", rent: 70, rents: [70, 200, 550, 1200, 1400, 1600], houseCost: 150, hotelCost: 150 },
  { id: 14, name: "SURPRISE", type: "card", icon: "❓" },
  { id: 15, name: "AIRPORT 2", type: "airport", icon: "✈️", price: "$290" },
  { id: 16, name: "UP", type: "india", countryCode: "IN", price: "$300", rent: 80, rents: [80, 220, 600, 1400, 1700, 2000], houseCost: 200, hotelCost: 200 },
  { id: 17, name: "Provence", type: "france", countryCode: "FR", price: "$300", rent: 80, rents: [80, 220, 600, 1400, 1700, 2000], houseCost: 200, hotelCost: 200 },
  { id: 18, name: "FIBER", type: "internet", icon: "🌐", price: "$310" },
  { id: 19, name: "Texas", type: "america", countryCode: "US", price: "$320", rent: 90, rents: [90, 250, 700, 1500, 1850, 2100], houseCost: 200, hotelCost: 200 },
  { id: 20, name: "REST HOUSE", type: "corner", icon: "🏨" },
  { id: 21, name: "Shanghai", type: "china", countryCode: "CN", price: "$350", rent: 100, rents: [100, 300, 750, 1700, 2000, 2300], houseCost: 200, hotelCost: 200 },
  { id: 22, name: "Wales", type: "uk", countryCode: "GB", price: "$350", rent: 100, rents: [100, 300, 750, 1700, 2000, 2300], houseCost: 200, hotelCost: 200 },
  { id: 23, name: "WIND", type: "electricity", icon: "🌪️", price: "$360" },
  { id: 24, name: "FIXED TAX", type: "tax", icon: "💰", price: "-$200" },
  { id: 25, name: "AIRPORT 3", type: "airport", icon: "✈️", price: "$370" },
  { id: 26, name: "Chittagong", type: "bangladesh", countryCode: "BD", price: "$380", rent: 120, rents: [120, 360, 850, 2000, 2200, 2400], houseCost: 200, hotelCost: 200 },
  { id: 27, name: "France", type: "france", countryCode: "FR", price: "$400", rent: 130, rents: [130, 390, 900, 2000, 2400, 2800], houseCost: 200, hotelCost: 200 },
  { id: 28, name: "SURPRISE", type: "card", icon: "❓" },
  { id: 29, name: "MP", type: "india", countryCode: "IN", price: "$400", rent: 140, rents: [140, 400, 900, 2000, 2400, 2800], houseCost: 200, hotelCost: 200 },
  { id: 30, name: "CLUB", type: "corner", icon: "🥂" },
  { id: 31, name: "Tokyo", type: "japan", countryCode: "JP", price: "$420", rent: 150, rents: [150, 450, 1000, 2200, 2600, 3000], houseCost: 300, hotelCost: 300 },
  { id: 32, name: "New York", type: "america", countryCode: "US", price: "$420", rent: 160, rents: [160, 450, 1000, 2200, 2600, 3000], houseCost: 300, hotelCost: 300 },
  { id: 33, name: "Punjab", type: "pakistan", countryCode: "PK", price: "$450", rent: 170, rents: [170, 500, 1100, 2400, 2800, 3200], houseCost: 300, hotelCost: 300 },
  { id: 34, name: "TAX", type: "tax", icon: "📉", price: "-$250" },
  { id: 35, name: "AIRPORT 4", type: "airport", icon: "✈️", price: "$460" },
  { id: 36, name: "England", type: "uk", countryCode: "GB", price: "$480", rent: 180, rents: [180, 500, 1200, 2500, 3000, 3500], houseCost: 300, hotelCost: 300 },
  { id: 37, name: "NUCLEAR", type: "electricity", icon: "☢️", price: "$490" },
  { id: 38, name: "5G NET", type: "internet", icon: "📡", price: "$495" },
  { id: 39, name: "Beijing", type: "china", countryCode: "CN", price: "$500", rent: 200, rents: [200, 600, 1400, 3000, 3500, 4000], houseCost: 300, hotelCost: 300 },
];

// Placeholder roster shown before the server's roster arrives. These are
// client-side TEMPLATES for the six seats, not authoritative players: the money
// here is only what the board renders during the brief pre-connect moment.
//
// It is deliberately seeded with the SAME value the server uses so the first
// paint doesn't show $0 and then jump, but the server's figure overwrites it as
// soon as the roster is broadcast (room:joined / room:players / game:sync), and
// the client never REPORTS this number back. Money is server-owned; this is a
// display default only.
const DISPLAY_STARTING_MONEY = 1500;

const DEFAULT_PLAYERS: Player[] = [
  { id: 1, name: "", color: "#8b5cf6", money: DISPLAY_STARTING_MONEY, position: 0, isCurrentPlayer: true, mood: "happy" },
  { id: 2, name: "", color: "#22c55e", money: DISPLAY_STARTING_MONEY, position: 0, mood: "happy" },
  { id: 3, name: "", color: "#ef4444", money: DISPLAY_STARTING_MONEY, position: 0, mood: "happy" },
  { id: 4, name: "", color: "#f59e0b", money: DISPLAY_STARTING_MONEY, position: 0, mood: "happy" },
  { id: 5, name: "", color: "#06b6d4", money: DISPLAY_STARTING_MONEY, position: 0, mood: "happy" },
  { id: 6, name: "", color: "#ec4899", money: DISPLAY_STARTING_MONEY, position: 0, mood: "happy" },
];

// The fixed colour palette a player may pick from, in picker order. This MUST
// match PLAYER_COLOR_PALETTE in backend/server.js — the server validates against
// its copy and rejects anything outside it, so these two lists are one contract.
//
// Exactly these nine, no additions or substitutions. The hexes are chosen to read
// clearly on the near-black board (#050508) and to stay separable at a glance.
// The two pairs that would otherwise collide are pulled apart deliberately:
//   * Cyan leans turquoise/teal (#00BCD4) while Deep Sky Blue leans true blue
//     (#2196F3) — different enough in both hue and lightness to never be confused.
//   * Lime (#CDDC39) is a yellow-green, clearly distinct from Emerald Green
//     (#00A86B), which is a deeper, bluer green.
// Yellow (#FFEB3B) vs Lime and Orange (#FF9800) vs Crimson Red (#E32636) are
// likewise separated in lightness as well as hue.
const PLAYER_COLOR_PALETTE: { name: string; hex: string }[] = [
  { name: "Baby Pink", hex: "#F4A6C0" },
  { name: "Crimson Red", hex: "#E32636" },
  { name: "Emerald Green", hex: "#00A86B" },
  { name: "Wildberry Purple", hex: "#8E44AD" },
  { name: "Deep Sky Blue", hex: "#2196F3" },
  { name: "Yellow", hex: "#FFEB3B" },
  { name: "Orange", hex: "#FF9800" },
  { name: "Cyan", hex: "#00BCD4" },
  { name: "Lime", hex: "#CDDC39" },
];

// Names are capped server-side too; this keeps the input honest up front.
const PLAYER_NAME_MAX = 20;

const INITIAL_PLAYERS: Player[] = DEFAULT_PLAYERS.slice(0, 2);

// Clean board at game start: nobody owns anything yet, no houses built.
const INITIAL_HOUSES: Record<number, number> = {};
const PROPERTY_OWNERSHIP: Record<number, number> = {};

const PROPERTY_TYPES = new Set(["bangladesh", "france", "india", "china", "america", "uk", "pakistan", "japan"]);

// Utility-style tiles (like Monopoly's railroads/utilities): no houses/hotels,
// instead rent scales purely with how many of that SAME type you own.
const UTILITY_TYPES = new Set(["electricity", "internet", "airport"]);
const OWNABLE_TYPES = new Set([...PROPERTY_TYPES, ...UTILITY_TYPES]);

// Rent tiers per type, indexed by (number owned - 1). Doubles with each
// additional tile owned - same escalation shape as classic railroad rent,
// just rescaled up to match this board's higher utility purchase prices.
const UTILITY_RENT_TABLE: Record<string, number[]> = {
  airport: [50, 100, 200, 400],
  electricity: [80, 200, 400],
  internet: [120, 300],
};

const BOARD_SIZE = BOARD_TILES.length;
const PASS_START_BONUS = 200;
const LAND_START_BONUS = 300;
// NOTE: there is deliberately NO client-side turn duration here. The server owns
// the clock (TURN_TIME_LIMIT_MS in backend/server.js) and publishes a
// `turnDeadline`; the client only RENDERS the time remaining against it. A local
// 120s constant used to live here, which meant the label could disagree with the
// server and implied the browser had a say in when a turn expires. It does not.

const formatTurnTime = (seconds: number) => {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
};

const BOARD_VMIN = 96;
const BOARD_BORDER_VMIN = 0.3 * 2;
const BOARD_PADDING_VMIN = 0.4 * 2;
const BOARD_GAP_VMIN = 0.45;
const CORNER_FR = 1.35;
const INNER_FR = 1;
const RING_SIZE = 11;
const TOTAL_FR = CORNER_FR * 2 + INNER_FR * 9;
const TRACK_SPACE_VMIN = BOARD_VMIN - BOARD_BORDER_VMIN - BOARD_PADDING_VMIN - BOARD_GAP_VMIN * (RING_SIZE - 1);
const UNIT_FR_VMIN = TRACK_SPACE_VMIN / TOTAL_FR;
const TILE_NARROW_VMIN = UNIT_FR_VMIN * INNER_FR;
const TILE_DEPTH_VMIN = UNIT_FR_VMIN * CORNER_FR;
const TILE_CONTENT_PADDING_VMIN = 0.6 * 2;
const CONTENT_BLOCK_WIDTH_VMIN = TILE_NARROW_VMIN - TILE_CONTENT_PADDING_VMIN;
const CONTENT_BLOCK_HEIGHT_VMIN = TILE_DEPTH_VMIN - TILE_CONTENT_PADDING_VMIN;

const parsePrice = (price?: string) => {
  if (!price) return null;
  const value = Number(price.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(value) ? value : null;
};

const calculateRent = (tile: Tile, houses: number) => {
  if (tile.rents && tile.rents[houses] !== undefined) return tile.rents[houses];
  if (!tile.rent) return 0;
  return Math.floor(tile.rent * (1 + houses * 0.6));
};

// Cyclic forward search for the closest tile of a given type — used by the
// Treasure Chest "advance to nearest Airport" outcome.
const findNearestTileIndex = (fromPos: number, type: string) => {
  for (let offset = 1; offset <= BOARD_SIZE; offset++) {
    const idx = (fromPos + offset) % BOARD_SIZE;
    if (BOARD_TILES[idx].type === type) return idx;
  }
  return fromPos;
};

const getTokenAnchor = (orientation: string, isCorner?: boolean, tileId?: number) => {
  if (isCorner) {
    if (tileId === 20) {
      return { top: "34%", left: "50%" };
    }
    return { top: "38%", left: "50%" };
  }
  switch (orientation) {
    case "bottom":
      return { top: "34%", left: "50%" };
    case "top":
      return { top: "66%", left: "50%" };
    case "left":
      return { top: "50%", left: "66%" };
    case "right":
      return { top: "50%", left: "34%" };
    default:
      return { top: "50%", left: "50%" };
  }
};

const getNameFontSize = (name: string) => {
  const extra = Math.max(0, name.length - 8);
  return Math.max(0.78, 1.1 - extra * 0.045);
};

// Splits an action-log line on any +$ / -$ amount and highlights it: green
// bold for a gain (+$200), red bold for a loss (-$100). Everything else in
// the line stays plain white/gray text.
const renderLogMessage = (msg: string) => {
  const parts = msg.split(/([+-]\$[0-9,]+)/g);
  return parts.map((part, idx) => {
    if (/^\+\$[0-9,]+$/.test(part)) {
      return (
        <span key={idx} className="font-black text-emerald-400 inline">
          {part}
        </span>
      );
    }
    if (/^-\$[0-9,]+$/.test(part)) {
      return (
        <span key={idx} className="font-black text-red-400 inline">
          {part}
        </span>
      );
    }
    return <span key={idx} className="inline">{part}</span>;
  });
};

// A log line is relevant to this player's personal balance history if
// either (a) they're the one acting - the line starts with their name - or
// (b) money moved TO them as the other party, e.g. someone else paying them
// rent ("Alex paid -$100 rent to You (+$100) on Bihar."), or a creditor
// seizing a bankrupt player's properties. Only lines carrying an actual
// dollar amount count, since this box is a money history, not a full log.
const isBalanceRelevant = (msg: string, playerName: string) => {
  if (!/[+-]\$[0-9,]+/.test(msg)) return false;
  if (msg.startsWith(`${playerName} `)) return true;
  if (msg.includes(`to ${playerName} (`)) return true;
  if (msg.includes(`${playerName} seized their properties`)) return true;
  return false;
};

// Build a unique id for one mutating action. Lives at module scope because it
// reads Date.now() and Math.random(), which are impure: defining it inside the
// component would make the component's render impure to the lint rules. The
// counter is passed in so each component instance keeps its own sequence.
const makeActionId = (seqRef: { current: number }) => {
  seqRef.current += 1;
  return `a${seqRef.current}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
};

// One bid-increment button in the auction modal.
//
// Extracted into its own component for a concrete reason: it owns the socket
// access for placing a bid. Reading `socketRef.current` from inside the auction
// modal's render body (where the buttons are produced by a `.map`) is a
// render-time ref access, which React forbids — the value is not needed to
// render. Here the read happens in this component's own click handler, which is
// exactly where a ref is meant to be used.
function BidButton({
  increment,
  currentBid,
  money,
  hasCurrentPassed,
  isCurrentHighest,
  onBid,
}: {
  increment: number;
  currentBid: number;
  money: number;
  hasCurrentPassed: boolean;
  isCurrentHighest: boolean;
  // Returns the updated auction on success, or null when the bid was refused
  // (already logged by the caller). The emit is the parent's job.
  onBid: (increment: number) => AuctionState | null;
}) {
  const resultingBid = currentBid + increment;
  const canAfford = money >= resultingBid;
  const isDisabled = !canAfford || hasCurrentPassed || isCurrentHighest;

  return (
    <button
      onClick={() => onBid(increment)}
      disabled={isDisabled}
      className={`flex flex-col items-center justify-center min-h-[48px] rounded-xl md:rounded-[1.2vmin] border-2 py-2 px-1 md:py-[1.4vmin] md:px-[1vmin] transition-all cursor-pointer ${
        isCurrentHighest
          ? "border-emerald-500/40 bg-emerald-950/40 text-emerald-300 opacity-60 cursor-not-allowed"
          : isDisabled
          ? "border-white/10 bg-white/5 text-gray-500 opacity-40 cursor-not-allowed"
          : "border-violet-400/80 bg-gradient-to-br from-violet-600 via-indigo-600 to-purple-700 text-white shadow-[0_0_1.6vmin_rgba(139,92,246,0.55)] hover:scale-[1.04] hover:brightness-110 active:scale-95"
      }`}
    >
      <span className="text-sm sm:text-base md:text-[1.8vmin] font-black leading-tight">
        {increment === 0 ? `Bid $${resultingBid}` : `+$${increment}`}
      </span>
      <span className="mt-0.5 md:mt-[0.2vmin] font-mono text-xs md:text-[1.35vmin] font-bold text-indigo-200 leading-none">
        (${resultingBid.toLocaleString()})
      </span>
    </button>
  );
}

const SOCKET_URL =
  process.env.NEXT_PUBLIC_SOCKET_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  "http://localhost:3001";

const SESSION_STORAGE_PREFIX = "monopoly:session:";
const LAST_ROOM_KEY = "monopoly:last-room";
const PLAYER_NAME_KEY = "monopoly:player-name";

const loadSessionToken = (room: string): string | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(`${SESSION_STORAGE_PREFIX}${room}`);
  } catch {
    return null;
  }
};

const getStoredLastRoom = (): string | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(LAST_ROOM_KEY);
  } catch {
    return null;
  }
};

const getStoredPlayerName = (): string => {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(PLAYER_NAME_KEY) || "";
  } catch {
    return "";
  }
};

const getLandingSessionResolution = () =>
  resolveLandingSessionState({
    search: typeof window !== "undefined" ? window.location.search : "",
    lastRoom: getStoredLastRoom(),
    getToken: loadSessionToken,
  });

const hasActiveRoomSession = (): boolean => getLandingSessionResolution().hasActiveSession;

const getPendingInvitationCode = (): string | null => getLandingSessionResolution().pendingInviteCode;

export default function GameBoard() {
  const socketRef = useRef<Socket | null>(null);
  const moveTimeoutRef = useRef<number | null>(null);
  const remoteMoveTimeoutRef = useRef<number | null>(null);

  // Unique id for ONE mutating action, so the server can tell a retry from a new
  // action. The server records every id it has applied (GameRoom.claimAction)
  // and drops any repeat, which is what stops a duplicated or re-sent frame
  // from moving money or a token twice. The id only has to be unique per action,
  // so a counter plus a random suffix is enough — it is not a security token, it
  // is a de-duplication key.
  //
  // The generator lives OUTSIDE the component (see makeActionId below) because
  // it reads Date.now() and Math.random(): those are impure, and calling them
  // from a function defined during render makes the whole component impure to
  // the lint rules. It is only ever invoked from event handlers.
  const actionSeqRef = useRef(0);
  const newActionId = () => makeActionId(actionSeqRef);

  // Periodic game:request-sync interval. Kept in a ref so both the disconnect
  // handler and the effect cleanup can stop it from outside the effect closure.
  const syncIntervalRef = useRef<number | null>(null);
  // Connection cycle counter distinguishing each discrete connection / reconnect.
  const connectCycleRef = useRef(0);
  // Handshake key deduplication ref so a reconnect cannot apply playerState twice.
  const lastRestoredHandshakeKeyRef = useRef<string | null>(null);
  const applyServerCardOutcomeRef = useRef<(data: CardDrawnEvent, source: "card:details" | "card:drawn") => void>(() => {});
  const applyGameStartedRef = useRef<(payload: GameStartedPayload) => void>(() => {});
  // Deduplicates card outcomes so the drawing player never processes both the
  // card:draw ack and the targeted card:details event for the same actionId.
  const processedCardActionsRef = useRef<Set<string>>(new Set());

  const [isConnected, setIsConnected] = useState(false);
  // Mirror of isConnected that the periodic sync interval can read without being
  // re-created (the socket effect runs once, so a plain state read there would be
  // stale by the time the interval fires).
  const isConnectedRef = useRef(false);
  const [connectionLabel, setConnectionLabel] = useState("Connecting...");
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copyLinkFailed, setCopyLinkFailed] = useState(false);

  // Session restoration and invite states:
  // Distinguish genuine invitations from reconnection to an existing session.
  const [isRestoringSession, setIsRestoringSession] = useState<boolean>(() => hasActiveRoomSession());
  const [inviteCode, setInviteCode] = useState<string | null>(() => getPendingInvitationCode());
  const [roomId, setRoomId] = useState<string | null>(() => getLandingSessionResolution().restoreRoomId);
  const [roomRole, setRoomRole] = useState<"host" | "guest" | null>(null);
  const [peerCount, setPeerCount] = useState(1);
  const [joinCode, setJoinCode] = useState(() => getLandingSessionResolution().initialJoinCode);
  const [lobbyError, setLobbyError] = useState<string | null>(null);
  // The name typed on the Create/Join screen. Required before either button can
  // be pressed; it rides along on room:create / room:join so the server's player
  // record is BORN with it, and the same value is reused by the settings panel.
  const [entryName, setEntryName] = useState(() => getStoredPlayerName().slice(0, PLAYER_NAME_MAX));
  // The colour step. There is deliberately NO `colorPickerOpen` state: whether
  // the picker is showing is derived from whether WE hold a colour yet, so a
  // refresh mid-picker naturally reopens it. `setColorPickerOpen` used to be
  // called from several places but nothing ever READ the flag — the render gates
  // on `needsColorPick` instead — so it was dead state that could drift out of
  // step with what was actually displayed.
  // The colour this player currently holds as the SERVER sees it. This is the
  // authority for what's taken — never a local guess.
  const [myColor, setMyColor] = useState<string | null>(null);
  // Staged colour selection on the dedicated CHOOSE YOUR COLOR screen.
  // Clicking a swatch highlights it locally; the colour is only submitted to
  // the server and entered into the game when the player presses "ENTER GAME".
  const [selectedColor, setSelectedColor] = useState<string | null>(null);
  const [isEnteringGame, setIsEnteringGame] = useState(false);
  // Flag indicating that the player has entered the game board.
  // Reconnecting players who already have a colour assigned are auto-entered.
  const [hasEnteredGame, setHasEnteredGame] = useState(false);
  // Transient feedback for a swatch that lost a race for the same colour.
  const [colorShake, setColorShake] = useState<string | null>(null);
  const [colorError, setColorError] = useState<string | null>(null);
  // True once the server has stamped the game as started. Mirrors the server's
  // room.isGameStarted, which is what actually enforces the lock on name/colour.
  const [serverGameStarted, setServerGameStarted] = useState(false);
  // The name typed on the Create/Join screen, mirrored into a ref so the socket
  // effect (mounted ONCE) can read it at room:joined time without re-subscribing
  // on every keystroke.
  const entryNameRef = useRef("");
  useEffect(() => {
    entryNameRef.current = entryName;
  }, [entryName]);
  // Durable session token issued by the server on join. Kept in memory for the
  // live socket and mirrored to localStorage (keyed by room code) so a page
  // refresh can rebind to the same player record via player:rejoin.
  const [sessionToken, setSessionToken] = useState<string | null>(() => getLandingSessionResolution().restoreToken);
  // Which player record in `players` this browser controls. Learned from the
  // server on a rejoin (playerState.me.id) so a refreshed client repaints the
  // correct seat instead of guessing from isCurrentPlayer.
  const [myPlayerId, setMyPlayerId] = useState<number | null>(null);
  const sessionTokenRef = useRef<string | null>(
    typeof window !== "undefined" ? getLandingSessionResolution().restoreToken : null
  );
  // Mirror of roomId that reconnect handlers can read without being re-created
  // (the socket effect runs once, so a plain state read there would be stale).
  const socketRoomRef = useRef<string | null>(getLandingSessionResolution().restoreRoomId);

  const [lobbyBusy, setLobbyBusy] = useState(false);
  const [dice, setDice] = useState<[number, number]>([1, 1]);
  const [rollTrigger, setRollTrigger] = useState(0);
  const [isRolling, setIsRolling] = useState(false);
  const [isMoving, setIsMoving] = useState(false);
  const [hasSkillCard, setHasSkillCard] = useState(true);
  const [showCardSelector, setShowCardSelector] = useState(false);
  const [selectedCardValue, setSelectedCardValue] = useState<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Sound settings (mute + separate SFX / music volume) live in lib/sound.ts and
  // are persisted there; the page only subscribes to them.
  const soundSettings = useSoundSettings();
  const soundEnabled = !soundSettings.muted;
  const toggleSound = () => {
    setSoundSettings({ muted: !soundSettings.muted });
  };
  const [activeModal, setActiveModal] = useState<Tile | null>(null);
  // Private card details shown ONLY to the drawing player (populated strictly
  // from server-targeted `card:details` for `myPlayerId`, never from `card:drawn`).
  const [privateCardModal, setPrivateCardModal] = useState<PrivateCardModalState | null>(null);
  const [showPrivateCardPopup, setShowPrivateCardPopup] = useState(false);
  // True while a player:moved ack or card:draw resolution is in-flight so
  // doubles extra-roll prompts NEVER appear before card resolution completes.
  const [pendingMoveAck, setPendingMoveAck] = useState(false);
  const [pendingCardDraw, setPendingCardDraw] = useState(false);
  const [pendingRentDebt, setPendingRentDebt] = useState<{
    ownerId: number;
    ownerName: string;
    tileId: number;
    tileName: string;
    owed: number;
  } | null>(null);
  const isRollingRef = useRef(false);
  const isMovingRef = useRef(false);
  const [specialModal, setSpecialModal] = useState<"treasure" | "surprise" | "tax" | "resthouse" | null>(null);
  const [propertyHouses, setPropertyHouses] = useState<Record<number, number>>(INITIAL_HOUSES);
  const [propertyOwnership, setPropertyOwnership] = useState<Record<number, number>>(PROPERTY_OWNERSHIP);
  const [propertyMortgaged, setPropertyMortgaged] = useState<Record<number, boolean>>({});
  const [players, setPlayers] = useState<Player[]>(INITIAL_PLAYERS);
  const [actionLog, setActionLog] = useState<string[]>(["Game setup ready. Configure settings below or roll dice to start!"]);

  // Append a line to the action log. Declared immediately after `actionLog` so
  // it sits ABOVE every handler that calls it: a `const` arrow function is not
  // hoisted, so defining it further down meant earlier handlers referenced a
  // binding that did not exist yet.
  //
  // useCallback keeps its identity stable — it is a dependency of other
  // useCallback handlers (handlePlaceBid), and a fresh function each render
  // would invalidate all of them on every render.
  const addLog = useCallback((msg: string) => {
    setActionLog((prev) => [msg, ...prev].slice(0, 60));
  }, []);

  const [gamePhase, setGamePhase] = useState<"YOUR TURN" | "ROLLING..." | "MOVING..." | "ACTION" | "END TURN">("YOUR TURN");
  const [winner, setWinner] = useState<Player | null>(null);
  // Mobile tab view state: "board" | "players"
  const [mobileTab, setMobileTab] = useState<"board" | "players">("board");
  const [escapingIds, setEscapingIds] = useState<number[]>([]);
  const [selectedPlayerId, setSelectedPlayerId] = useState<number | null>(null);
  const [hostPlayerId, setHostPlayerId] = useState<number | null>(null);
  const [restHousePot, setRestHousePot] = useState(0);

  // Game Setup & Settings states (editable before game start, locked after)
  const [isGameStarted, setIsGameStarted] = useState(false);
  const [isStartingGame, setIsStartingGame] = useState(false);
  const isGameStartedRef = useRef(false);
  useEffect(() => {
    isGameStartedRef.current = isGameStarted;
  }, [isGameStarted]);
  const [startingCash, setStartingCash] = useState(DISPLAY_STARTING_MONEY);
  const [passStartBonus, setPassStartBonus] = useState(PASS_START_BONUS);
  const [landStartBonus, setLandStartBonus] = useState(LAND_START_BONUS);
  const [fastMode, setFastMode] = useState(false);
  // Whether landing on REST HOUSE feeds the shared pot. Read by
  // collectToRestHouse() and the landing logic; there is no UI control that
  // flips it yet, so it is declared const-style (the setter is intentionally not
  // destructured — the value is part of the rules, not a user preference).
  const enableRestHousePot = true;
  // Rest House mode: "pot" = classic pot that pays out to whoever lands on it,
  // "rest" = no money at all, landing just makes the player skip one turn.
  const [restHouseMode, setRestHouseMode] = useState<"pot" | "rest">("pot");
  const [enableMovementCards, setEnableMovementCards] = useState(true);
  const [enableTrading, setEnableTrading] = useState(true);
  // Mortgage = selling property back to bank / selling houses off (half price)
  const [enableMortgage, setEnableMortgage] = useState(true);
  // If true, players in JAIL still collect rent when others land on their tiles
  const [jailCollectsRent, setJailCollectsRent] = useState(false);
  const [enableAuction, setEnableAuction] = useState(true);
  const [activeAuction, setActiveAuction] = useState<AuctionState | null>(null);
  // NOTE: an `activeAuctionRef` used to mirror this state, but nothing ever READ
  // it — every consumer uses the state directly. A ref that is only ever written
  // is dead weight that can silently diverge, so it is gone.
  const [isSettingsExpanded, setIsSettingsExpanded] = useState(false);
  // The room's player CEILING (2..6). This is a maximum, not a target: the game
  // can start with any count from 2 up to this, and once this many players have
  // joined the server refuses further joins. Enforced server-side too.
  const [maxPlayers, setMaxPlayers] = useState(6);
  // Authoritative doubles & per-turn roll state
  const [consecutiveDoubles, setConsecutiveDoubles] = useState(0);
  const [hasExtraTurn, setHasExtraTurn] = useState(false);
  const [hasRolledThisTurn, setHasRolledThisTurn] = useState(false);
  // Turn Timer state. The AUTHORITATIVE clock lives on the server now: the
  // client only renders a countdown derived from the deadline the server sends
  // (in room:joined / turn:changed). turnTimeLeft is a display value; the client
  // never eliminates anyone on its own clock. It starts at 0 rather than at some
  // local duration: until the server's first deadline arrives there is nothing
  // authoritative to show.
  const [turnDeadline, setTurnDeadline] = useState<number | null>(null);
  // A ticking clock used ONLY to re-render the derived countdown once a second.
  // It is never compared against a duration and never decides anything.
  const [clockNow, setClockNow] = useState(() => Date.now());

  // Vote Kick & Voluntary Bankrupt states
  const [isVoteKickOpen, setIsVoteKickOpen] = useState(false);
  const [kickVotes, setKickVotes] = useState<Record<number, number[]>>({});
  const [showBankruptModal, setShowBankruptModal] = useState(false);
  const [bankruptCandidateId, setBankruptCandidateId] = useState<number | null>(null);

  // Trading & Negotiation states
  const [trades, setTrades] = useState<TradeProposal[]>([]);
  const [activeTradeModal, setActiveTradeModal] = useState<"create" | "view" | null>(null);
  const [selectedTradeId, setSelectedTradeId] = useState<string | null>(null);
  const [tradeDraftTargetId, setTradeDraftTargetId] = useState<number | null>(null);
  const [tradeDraftOfferedMoney, setTradeDraftOfferedMoney] = useState<number>(0);
  const [tradeDraftRequestedMoney, setTradeDraftRequestedMoney] = useState<number>(0);
  const [tradeDraftOfferedPropIds, setTradeDraftOfferedPropIds] = useState<number[]>([]);
  const [tradeDraftRequestedPropIds, setTradeDraftRequestedPropIds] = useState<number[]>([]);
  const [negotiatingTradeId, setNegotiatingTradeId] = useState<string | null>(null);

  // Chat system states
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [unreadChatCount, setUnreadChatCount] = useState(0);
  const chatMessagesEndRef = useRef<HTMLDivElement | null>(null);
  const isChatOpenRef = useRef(isChatOpen);
  // Same reasoning as activeAuctionRef: sync the mirror after commit, not during
  // render, so a discarded render can't leave the ref ahead of the real state.
  useEffect(() => {
    isChatOpenRef.current = isChatOpen;
  }, [isChatOpen]);

  // Clear the unread badge when the chat opens. The badge is reset in the click
  // handler that OPENS the chat (see the toggle), so this effect only needs to
  // do the scroll — which is a DOM side effect, not a state write. Removing the
  // setState from here is what stops the effect from scheduling a second render
  // on every open.
  useEffect(() => {
    if (isChatOpen) {
      chatMessagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [isChatOpen, chatMessages]);

  const currentPlayer = useMemo(() => players.find((p) => p.isCurrentPlayer), [players]);
  const alivePlayers = useMemo(() => players.filter((p) => !p.isBankrupt), [players]);
  const myPlayer = useMemo(
    () => (myPlayerId !== null ? players.find((p) => p.id === myPlayerId) ?? null : null),
    [players, myPlayerId]
  );
  const isMyTurn = computeIsMyTurn(roomId, myPlayerId, currentPlayer?.id);

  const normalizePlayerNames = (list: Player[]) =>
    list.map((p) => ({
      ...p,
      name: p.name.trim() ? p.name.trim() : `Player ${p.id}`,
    }));

  const handlePlayerCountChange = (count: number) => {
    if (isGameStarted) return;
    if (roomId && roomRole === "guest") return;
    if (count < 2 || count > 6) return;

    // This is a CEILING, not a headcount. The board keeps all 6 seats available
    // to render, and the game may start with ANY number from 2 up to this value —
    // so we never trim the roster down to `count` (that would force an exact
    // player count, which is the behaviour this setting is meant to stop having).
    setMaxPlayers(count);
    // The server owns the ceiling (it enforces it on join), so push the change
    // rather than keeping it purely local.
    socketRef.current?.emit("player:set-max-players", { maxPlayers: count }, () => {
      // The authoritative value comes back in room:players.
    });
    addLog(`⚙️ Max players set to ${count}.`);
  };

  const updateRoomSettings = (patch: Partial<RestoredRoomSettings>) => {
    if (isGameStarted) return;
    if (roomRole === "guest") return; // Guests cannot modify settings
    if (socketRef.current?.connected && roomId) {
      socketRef.current.emit("room:update-settings", { settings: patch }, (res: { ok: boolean; settings?: RestoredRoomSettings; error?: string }) => {
        if (res && res.ok && res.settings) {
          const s = res.settings;
          if (typeof s.fastMode === "boolean") setFastMode(s.fastMode);
          if (s.restHouseMode === "pot" || s.restHouseMode === "rest") setRestHouseMode(s.restHouseMode);
          if (typeof s.enableTrading === "boolean") setEnableTrading(s.enableTrading);
          if (typeof s.enableMortgage === "boolean") setEnableMortgage(s.enableMortgage);
          if (typeof s.jailCollectsRent === "boolean") setJailCollectsRent(s.jailCollectsRent);
          if (typeof s.enableAuction === "boolean") setEnableAuction(s.enableAuction);
          if (typeof s.enableMovementCards === "boolean") setEnableMovementCards(s.enableMovementCards);
        }
      });
    } else {
      // Local/offline fallback
      if (typeof patch.fastMode === "boolean") setFastMode(patch.fastMode);
      if (patch.restHouseMode === "pot" || patch.restHouseMode === "rest") setRestHouseMode(patch.restHouseMode);
      if (typeof patch.enableTrading === "boolean") setEnableTrading(patch.enableTrading);
      if (typeof patch.enableMortgage === "boolean") setEnableMortgage(patch.enableMortgage);
      if (typeof patch.jailCollectsRent === "boolean") setJailCollectsRent(patch.jailCollectsRent);
      if (typeof patch.enableAuction === "boolean") setEnableAuction(patch.enableAuction);
      if (typeof patch.enableMovementCards === "boolean") setEnableMovementCards(patch.enableMovementCards);
    }
  };

  const handlePlayerNameChange = (playerId: number, newName: string) => {    if (isGameStarted) return;
    setPlayers((prev) =>
      prev.map((p) => (p.id === playerId ? { ...p, name: newName } : p))
    );
  };

  const handleStartingCashChange = (cash: number) => {
    if (isGameStarted || (roomId && roomRole === "guest")) return;
    setStartingCash(cash);
    setPlayers((prev) => prev.map((p) => ({ ...p, money: cash })));
    addLog(`⚙️ Starting cash updated to $${cash.toLocaleString()}`);
  };

  const handleBonusPresetChange = (passBonus: number, landBonus: number) => {
    if (isGameStarted || (roomId && roomRole === "guest")) return;
    setPassStartBonus(passBonus);
    setLandStartBonus(landBonus);
    addLog(`⚙️ START bonus updated: Pass +$${passBonus} / Land +$${landBonus}`);
  };

  const handlePassBonusChange = (value: number) => {
    if (isGameStarted || (roomId && roomRole === "guest")) return;
    setPassStartBonus(value);
    addLog(`⚙️ Pass START bonus updated to +$${value}`);
  };

  const handleLandBonusChange = (value: number) => {
    if (isGameStarted || (roomId && roomRole === "guest")) return;
    setLandStartBonus(value);
    addLog(`⚙️ Land START bonus updated to +$${value}`);
  };

  const applyGameStarted = useCallback((payload: GameStartedPayload) => {
    const normalized = extractAuthoritativeStartState(payload);
    if (!normalized) return;

    const alreadyStarted = isGameStartedRef.current;
    isGameStartedRef.current = true;
    setIsStartingGame(false);
    setIsGameStarted(true);
    setServerGameStarted(true);
    if (!isRollingRef.current && !isMovingRef.current) {
      setGamePhase("YOUR TURN");
      setHasRolledThisTurn(false);
      setHasExtraTurn(false);
      setConsecutiveDoubles(0);
    }

    if (normalized.players) {
      setPlayers((prev) => {
        const merged = mergeServerRoster(normalized.players as unknown as Player[], prev);
        return normalized.currentTurnPlayerId !== null
          ? merged.map((p) => ({ ...p, isCurrentPlayer: p.id === normalized.currentTurnPlayerId }))
          : merged;
      });
    } else if (normalized.currentTurnPlayerId !== null) {
      const turnId = normalized.currentTurnPlayerId;
      setPlayers((prev) => prev.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })));
    }

    if (normalized.settings) {
      const s = normalized.settings;
      if (typeof s.fastMode === "boolean") setFastMode(s.fastMode);
      if (s.restHouseMode === "pot" || s.restHouseMode === "rest") setRestHouseMode(s.restHouseMode);
      if (typeof s.enableTrading === "boolean") setEnableTrading(s.enableTrading);
      if (typeof s.enableMortgage === "boolean") setEnableMortgage(s.enableMortgage);
      if (typeof s.jailCollectsRent === "boolean") setJailCollectsRent(s.jailCollectsRent);
      if (typeof s.enableAuction === "boolean") setEnableAuction(s.enableAuction);
      if (typeof s.enableMovementCards === "boolean") setEnableMovementCards(s.enableMovementCards);
    }

    if (typeof normalized.maxPlayers === "number") setMaxPlayers(normalized.maxPlayers);
    if (normalized.turnDeadline !== null) setTurnDeadline(normalized.turnDeadline);

    if (!alreadyStarted) {
      const playerCount = normalized.players?.filter((p) => p.hasSeat).length ?? normalized.players?.length ?? 2;
      const starterId = normalized.startingPlayerId ?? normalized.currentTurnPlayerId;
      const starterName =
        normalized.players?.find((p) => p.id === starterId)?.name ||
        playersRef.current.find((p) => p.id === starterId)?.name ||
        (starterId ? `Player ${starterId}` : null);
      addLog(
        starterName
          ? `🎮 Game started with ${playerCount} players! ${starterName} goes first.`
          : `🎮 Game started with ${playerCount} players! Settings are now locked in.`
      );
    }
  }, [addLog]);

  useEffect(() => {
    applyGameStartedRef.current = applyGameStarted;
  }, [applyGameStarted]);

  const handleStartGame = () => {
    if (isGameStarted || isStartingGame) return;

    // Multiplayer: only the host may request game start, and transition happens
    // strictly from the server's authoritative response/broadcast.
    if (roomId) {
      if (roomRole !== "host") {
        addLog("⚠️ Only the host can start the game.");
        return;
      }
      const seated = playersRef.current.filter((p) => p.hasSeat).length;
      if (seated < 2) {
        addLog("⚠️ Need at least 2 players to start.");
        return;
      }
      if (!socketRef.current?.connected) {
        addLog("⚠️ Cannot start game while disconnected from server.");
        return;
      }
      setIsStartingGame(true);
      socketRef.current.emit(
        "game:start",
        {},
        (res: { ok: boolean; state?: GameStartedPayload; code?: string; error?: string } | null) => {
          setIsStartingGame(false);
          if (res && res.ok && res.state) {
            applyGameStarted(res.state);
          } else if (res && res.ok === false) {
            addLog(`⚠️ Cannot start game: ${res.error || res.code || "request refused"}`);
          }
        }
      );
      return;
    }

    // Offline / single-device fallback
    const seated = playersRef.current.filter((p) => p.hasSeat || p.name.trim()).length;
    if (seated < 2) {
      addLog("⚠️ Need at least 2 players to start.");
      return;
    }
    setPlayers((prev) => normalizePlayerNames(prev));
    isGameStartedRef.current = true;
    setIsGameStarted(true);
    setTurnDeadline(null);
    addLog(`🎮 Game started with ${seated} players! Settings are now locked in.`);
  };

  const playersRef = useRef(players);

  useEffect(() => {
    playersRef.current = players;
  }, [players]);

  // Mirror of myPlayerId for socket handlers mounted once: lets them tell the
  // local player's own roll/card apart from a peer's without re-subscribing.
  const myPlayerIdRef = useRef<number | null>(null);
  const updateMyPlayerId = useCallback((id: number | null) => {
    myPlayerIdRef.current = id;
    setMyPlayerId(id);
  }, []);
  useEffect(() => {
    myPlayerIdRef.current = myPlayerId;
  }, [myPlayerId]);

  // Which player the in-flight dice animation is settling FOR. Set when a roll is
  // started (locally by rollDice, remotely by the player:rolled listener) so the
  // shared handleDiceSettled knows whose movement/landing to replay. Cleared once
  // consumed. pendingRollRemoteRef marks that animation as a peer's roll, so the
  // settle path replays it without re-broadcasting it.
  const pendingRollPlayerIdRef = useRef<number | null>(null);
  const pendingRollRemoteRef = useRef(false);

  // Mirror of propertyOwnership for socket handlers that need the latest
  // ownership without re-subscribing (e.g. clearing houses on an elimination).
  const propertyOwnershipRef = useRef(propertyOwnership);

  useEffect(() => {
    propertyOwnershipRef.current = propertyOwnership;
  }, [propertyOwnership]);

  // Authoritative permissions for the currently open property modal.
  // In multiplayer, Buy / Pass & Auction / mandatory-decision locks apply ONLY
  // to the acting player whose turn it is AND who is actually standing on the
  // unowned tile — never to spectators or other players.
  const actingModalPlayer = roomId ? myPlayer : currentPlayer;
  const activeModalPermissions = computePropertyModalPermissions({
    tileId: activeModal ? activeModal.id : null,
    isOwnable: activeModal ? OWNABLE_TYPES.has(activeModal.type) : false,
    tilePrice: activeModal ? parsePrice(activeModal.price) : null,
    tileOwnerId: activeModal ? propertyOwnership[activeModal.id] : undefined,
    roomId,
    myPlayerId,
    currentTurnPlayerId: currentPlayer?.id,
    actingPlayerPosition: actingModalPlayer?.position,
    actingPlayerMoney: actingModalPlayer?.money ?? 0,
    enableAuction,
  });
  const mandatoryPropertyDecision = activeModalPermissions.isMandatoryDecision;
  const mandatoryPropertyDecisionRef = useRef(mandatoryPropertyDecision);
  useEffect(() => {
    mandatoryPropertyDecisionRef.current = mandatoryPropertyDecision;
  }, [mandatoryPropertyDecision]);

  useEffect(() => {
    socketRoomRef.current = roomId;
  }, [roomId]);

  useEffect(() => {
    isConnectedRef.current = isConnected;
  }, [isConnected]);

  // Reflect room code in the browser URL query parameter without triggering full page reload.
  const updateBrowserUrlWithRoom = useCallback((code: string | null) => {
    if (typeof window === "undefined") return;
    try {
      const url = new URL(window.location.href);
      if (code) {
        url.searchParams.set("room", code);
      } else {
        url.searchParams.delete("room");
        url.searchParams.delete("code");
        url.searchParams.delete("join");
      }
      window.history.replaceState(null, "", url.toString());
    } catch {
      // ignore
    }
  }, []);

  const savePlayerName = (name: string) => {
    try {
      window.localStorage.setItem(PLAYER_NAME_KEY, name);
    } catch {
      // ignore
    }
  };

  // On first mount:
  // 1. Remember the last room code so the socket effect can attempt player:rejoin.
  // 2. Pre-fill any saved player name from previous sessions.
  // 3. Detect genuine invite parameters from the URL (?room=... / ?code=... / ?join=...).
  //    Crucially: NEVER mistake the player's own active room session for a new invitation.
  useEffect(() => {
    try {
      const resolution = getLandingSessionResolution();
      if (resolution.hasActiveSession && resolution.restoreRoomId && resolution.restoreToken) {
        socketRoomRef.current = resolution.restoreRoomId;
        sessionTokenRef.current = resolution.restoreToken;
        setSessionToken(resolution.restoreToken);
        setRoomId(resolution.restoreRoomId);
        setIsRestoringSession(true);
      } else {
        socketRoomRef.current = null;
        setIsRestoringSession(false);
      }
      const savedName = getStoredPlayerName();
      if (savedName) setEntryName((prev) => prev || savedName.slice(0, PLAYER_NAME_MAX));

      if (resolution.pendingInviteCode) {
        setJoinCode(resolution.pendingInviteCode);
        setInviteCode(resolution.pendingInviteCode);
      } else {
        setInviteCode(null);
      }
    } catch {
      // ignore
    }
  }, []);

  const rememberLastRoom = (room: string) => {
    try {
      window.localStorage.setItem(LAST_ROOM_KEY, room);
    } catch {
      // ignore
    }
  };

  const saveSessionToken = (room: string, token: string) => {
    setSessionToken(token);
    sessionTokenRef.current = token;
    try {
      window.localStorage.setItem(`${SESSION_STORAGE_PREFIX}${room}`, token);
    } catch {
      // localStorage can be unavailable (private mode / blocked) — the in-memory
      // token still works for this tab's lifetime, so this is non-fatal.
    }
  };

  const clearSessionToken = (room: string) => {
    setSessionToken(null);
    sessionTokenRef.current = null;
    try {
      window.localStorage.removeItem(`${SESSION_STORAGE_PREFIX}${room}`);
    } catch {
      // ignore
    }
  };

  // The server's player records are deliberately money stubs: it seeds every
  // seat with $0 and only learns a real balance when a client reports one via
  // player:moved (see the "money still 0 stub" note on property:bought in
  // backend/server.js). So the CLIENT is the source of truth for balances, and a
  // restore/sync payload must never be allowed to overwrite a live balance with
  // the server's $0 stub — that would reset everyone to $0 on every sync.
  //
  // Merge policy (same as the room:players handler): adopt server-owned identity
  // and board facts, but keep the money/position we already track locally for a
  // player we know. A player we've never seen is taken verbatim.
  const mergeServerRoster = (incoming: Player[], prev: Player[]): Player[] => {
    const byId = new Map(prev.map((p) => [p.id, p]));
    return incoming.map((next) => {
      const local = byId.get(next.id);
      if (!local) return next;
      return {
        ...next,
        money: typeof next.money === "number" ? next.money : local.money,
        position: typeof next.position === "number" ? next.position : local.position,
        mood: next.mood ?? local.mood,
        inJail: typeof next.inJail === "boolean" ? next.inJail : (local.inJail ?? false),
        jailTurns: typeof next.jailTurns === "number" ? next.jailTurns : (local.jailTurns ?? 0),
        jailCards: typeof next.jailCards === "number" ? next.jailCards : (local.jailCards ?? 0),
        isBankrupt: typeof next.isBankrupt === "boolean" ? next.isBankrupt : (local.isBankrupt ?? false),
        isResting: typeof next.isResting === "boolean" ? next.isResting : (local.isResting ?? false),
        isCurrentPlayer: typeof next.isCurrentPlayer === "boolean" ? next.isCurrentPlayer : (local.isCurrentPlayer ?? false),
      };
    });
  };

  // Repaint the whole board from a rejoin payload. Called when the server
  // returns playerState on a successful player:rejoin — replaces the default
  // blank slate with this player's real money, position, properties, and any
  // in-flight trade/auction they're party to.
  //
  // The mapping payload -> state is a PURE function (computeRestoredState) so it
  // can be tested headlessly against a real server payload; this closure only
  // applies its result to the setters. A null field means "leave that slice
  // untouched" rather than "clear it".
  // `handshakeKey` provides deduplication so that a given reconnect handshake
  // cannot apply playerState twice between the ack callback and room:joined event.
  const applyRestoredState = (restored: PlayerRestoreState, handshakeKey?: string) => {
    if (handshakeKey) {
      if (lastRestoredHandshakeKeyRef.current === handshakeKey) {
        return;
      }
      lastRestoredHandshakeKeyRef.current = handshakeKey;
    }
    const next = computeRestoredState<Player, TradeProposal, ChatMessage>(restored);
    if (next.players) {
      const turnId = next.currentTurnPlayerId;
      setPlayers(
        turnId !== null
          ? next.players.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId }))
          : next.players
      );
      // NOTE: no manual `playersRef.current = merged` here. The ref is kept in
      // sync by a single effect watching `players` (see below), so writing it
      // from a handler as well was redundant and a way for the two to drift.
    } else if (next.currentTurnPlayerId !== null) {
      const turnId = next.currentTurnPlayerId;
      setPlayers((prev) => prev.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })));
    }
    if (typeof next.maxPlayers === "number") setMaxPlayers(next.maxPlayers);
    if (next.propertyOwnership) setPropertyOwnership(next.propertyOwnership);
    if (next.propertyHouses) setPropertyHouses(next.propertyHouses);
    if (next.propertyMortgaged) setPropertyMortgaged(next.propertyMortgaged);
    if (next.trades) setTrades(next.trades);
    if (next.chatMessages) setChatMessages(next.chatMessages);
    setActiveAuction(next.activeAuction as AuctionState | null);
    if (typeof next.consecutiveDoubles === "number") setConsecutiveDoubles(next.consecutiveDoubles);
    if (typeof next.hasExtraTurn === "boolean") setHasExtraTurn(next.hasExtraTurn);
    if (typeof next.hasRolledThisTurn === "boolean") setHasRolledThisTurn(next.hasRolledThisTurn);
    if (next.myPlayerId !== null) updateMyPlayerId(next.myPlayerId);
    // Refresh/reconnect must NEVER leak another player's card or pending purchase modal.
    setPrivateCardModal(null);
    setShowPrivateCardPopup(false);
    if (
      next.pendingAction &&
      next.pendingAction.type === "buy_property" &&
      next.myPlayerId !== null &&
      next.pendingAction.playerId === next.myPlayerId &&
      !next.activeAuction
    ) {
      const pendingTile = BOARD_TILES[next.pendingAction.tileId] ?? null;
      setActiveModal(pendingTile);
    } else {
      setActiveModal(null);
    }
    if (typeof next.restHousePot === "number") setRestHousePot(next.restHousePot);
    if (restored.kickVotes) setKickVotes(restored.kickVotes);
    if (next.settings) {
      if (typeof next.settings.fastMode === "boolean") setFastMode(next.settings.fastMode);
      if (next.settings.restHouseMode === "pot" || next.settings.restHouseMode === "rest") {
        setRestHouseMode(next.settings.restHouseMode);
      }
      if (typeof next.settings.enableTrading === "boolean") setEnableTrading(next.settings.enableTrading);
      if (typeof next.settings.enableMortgage === "boolean") setEnableMortgage(next.settings.enableMortgage);
      if (typeof next.settings.jailCollectsRent === "boolean") setJailCollectsRent(next.settings.jailCollectsRent);
      if (typeof next.settings.enableAuction === "boolean") setEnableAuction(next.settings.enableAuction);
      if (typeof next.settings.enableMovementCards === "boolean") setEnableMovementCards(next.settings.enableMovementCards);
    }
    // Adopt the server's turn clock so the rejoin repaints the correct turn and
    // countdown immediately, rather than waiting for the next turn:changed.
    if (next.turnDeadline !== null) setTurnDeadline(next.turnDeadline);
    if (next.isGameStarted) {
      setGamePhase(next.hasRolledThisTurn ? (next.hasExtraTurn ? "ACTION" : "END TURN") : "YOUR TURN");
    }
    setIsRolling(false);
    setIsMoving(false);

    // Authoritative game progress flag + host/guest role from server.
    isGameStartedRef.current = next.isGameStarted;
    setIsStartingGame(false);
    setIsGameStarted(next.isGameStarted);
    setServerGameStarted(next.isGameStarted);
    if (typeof (restored as { hostPlayerId?: number | null })?.hostPlayerId === "number") {
      setHostPlayerId((restored as { hostPlayerId?: number | null }).hostPlayerId!);
    }
    if (next.role) {
      setRoomRole(next.role);
    }

    // Repaint this player's own identity from the server's record.
    // NOTE: we deliberately do NOT open the picker from here any more. Whether
    // the colour step is still pending is decided in ONE place, from the live
    // roster (see the `needsColorPick` effect below), because this restore path
    // runs before the roster is fully populated and would otherwise flash the
    // picker at a player who already owns a colour.
    const restoredMe = next.players?.find((p) => p.id === next.myPlayerId);
    if (restoredMe) {
      if (restoredMe.name) setEntryName(restoredMe.name);
      setMyColor(restoredMe.color || null);
      setSelectedColor(restoredMe.color || null);
      if (restoredMe.color) {
        setHasEnteredGame(true);
      }
    }

    addLog(next.logMessage);
  };

  // Drift correction from a game:sync payload. Shares the pure computeRestoredState
  // mapping with applyRestoredState, but deliberately skips two of its side effects:
  //   - it does NOT set myPlayerId: game:sync carries no `me` field, so
  //     computeRestoredState returns myPlayerId=null anyway; the acting client
  //     already knows its own seat and a periodic sync must not clobber it.
  //   - it does NOT setIsGameStarted or log the rejoin-flavored "♻️ Reconnected"
  //     line — a periodic sync isn't a reconnect, and that message would
  //     misleadingly report "$0 on hand" since game:sync has no `me`.
  const applySyncState = (restored: PlayerRestoreState) => {
    const next = computeRestoredState<Player, TradeProposal, ChatMessage>(restored);
    if (next.players) {
      // This is the periodic drift-correction path — the one that fires every 15s
      // while sitting in a room, which is exactly when the $0 reset would bite.
      // Merge so board facts get corrected WITHOUT resetting balances to the
      // server's money stub.
      const merged = mergeServerRoster(next.players, playersRef.current);
      if (next.currentTurnPlayerId !== null) {
        const turnId = next.currentTurnPlayerId;
        setPlayers(merged.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })));
      } else {
        setPlayers(merged);
      }
      // Ref synced by the `players` effect, as above.
    } else if (next.currentTurnPlayerId !== null) {
      const turnId = next.currentTurnPlayerId;
      setPlayers((prev) => prev.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })));
    }
    if (next.propertyOwnership) setPropertyOwnership(next.propertyOwnership);
    if (next.propertyHouses) setPropertyHouses(next.propertyHouses);
    if (next.propertyMortgaged) setPropertyMortgaged(next.propertyMortgaged);
    if (next.trades) setTrades(next.trades);
    if (next.chatMessages) setChatMessages(next.chatMessages);
    if (typeof next.restHousePot === "number") setRestHousePot(next.restHousePot);
    if (restored.kickVotes) setKickVotes(restored.kickVotes);
    if (next.settings) {
      if (typeof next.settings.fastMode === "boolean") setFastMode(next.settings.fastMode);
      if (next.settings.restHouseMode === "pot" || next.settings.restHouseMode === "rest") {
        setRestHouseMode(next.settings.restHouseMode);
      }
      if (typeof next.settings.enableTrading === "boolean") setEnableTrading(next.settings.enableTrading);
      if (typeof next.settings.enableMortgage === "boolean") setEnableMortgage(next.settings.enableMortgage);
      if (typeof next.settings.jailCollectsRent === "boolean") setJailCollectsRent(next.settings.jailCollectsRent);
      if (typeof next.settings.enableAuction === "boolean") setEnableAuction(next.settings.enableAuction);
      if (typeof next.settings.enableMovementCards === "boolean") setEnableMovementCards(next.settings.enableMovementCards);
    }
    if (typeof next.consecutiveDoubles === "number") setConsecutiveDoubles(next.consecutiveDoubles);
    if (typeof next.hasExtraTurn === "boolean") setHasExtraTurn(next.hasExtraTurn);
    if (typeof next.hasRolledThisTurn === "boolean" && !isRollingRef.current && !isMovingRef.current) {
      setHasRolledThisTurn(next.hasRolledThisTurn);
    }
    setActiveAuction(next.activeAuction as AuctionState | null);
    if (next.turnDeadline !== null) setTurnDeadline(next.turnDeadline);
    // deliberately NOT touching myPlayerId or isGameStarted here — this is a
    // drift correction for an already-known player, not an identity restore.
    // The one exception is the server's game-started flag, which is a monotonic
    // fact (once true it stays true) and is what the name/colour lock reads.
    if (typeof (restored as { hostPlayerId?: number | null })?.hostPlayerId === "number") {
      setHostPlayerId((restored as { hostPlayerId?: number | null }).hostPlayerId!);
    }
    if (restored.isGameStarted === true) {
      isGameStartedRef.current = true;
      setIsGameStarted(true);
      setServerGameStarted(true);
    }
  };

  // Wipe EVERY trace of the previous session so a new one genuinely starts from
  // the beginning. Used when a rejoin is refused (the room was ended because its
  // last player left, or the token expired) — the server has no record of us any
  // more, so leaving any of this state behind would leak the old game into the
  // new room (stale players, a colour we no longer own, a started-game flag).
  //
  // Declared HERE, above the socket effect below, because that effect calls it
  // when a rejoin is refused. A `const` arrow function is not hoisted, so
  // defining it after the effect left the effect closing over a binding that did
  // not exist yet when its callback ran.
  const resetToFreshSession = () => {
    lastRestoredHandshakeKeyRef.current = null;
    socketRoomRef.current = null;
    setIsRestoringSession(false);
    // Identity + room membership.
    setRoomId(null);
    setRoomRole(null);
    setPeerCount(1);
    updateMyPlayerId(null);
    processedCardActionsRef.current.clear();
    setActiveModal(null);
    setPrivateCardModal(null);
    setShowPrivateCardPopup(false);
    setConsecutiveDoubles(0);
    setHasExtraTurn(false);
    setHasRolledThisTurn(false);
    if (moveTimeoutRef.current !== null) {
      window.clearTimeout(moveTimeoutRef.current);
      moveTimeoutRef.current = null;
    }
    if (remoteMoveTimeoutRef.current !== null) {
      window.clearTimeout(remoteMoveTimeoutRef.current);
      remoteMoveTimeoutRef.current = null;
    }
    setSessionToken(null);
    sessionTokenRef.current = null;
    // Identity choices, so the picker starts clean.
    setMyColor(null);
    setSelectedColor(null);
    setIsEnteringGame(false);
    setHasEnteredGame(false);
    setEntryName("");
    setColorError(null);
    // Game state, so the board is not carrying a finished/other game.
    setPlayers(INITIAL_PLAYERS);
    setPropertyOwnership({});
    setPropertyHouses({});
    setPropertyMortgaged({});
    setActiveAuction(null);
    setTrades([]);
    setChatMessages([]);
    setKickVotes({});
    setRestHousePot(0);
    setTurnDeadline(null);
    setActionLog([]);
    setShowBankruptModal(false);
    setBankruptCandidateId(null);
    setSpecialModal(null);
    setShowCardSelector(false);
    setSelectedCardValue(null);
    setPendingMoveAck(false);
    setPendingCardDraw(false);
    setPendingRentDebt(null);
    setLobbyError(null);
    setLobbyBusy(false);
    setWinner(null);
    isGameStartedRef.current = false;
    setIsStartingGame(false);
    setIsGameStarted(false);
    setServerGameStarted(false);
    isRollingRef.current = false;
    isMovingRef.current = false;
    pendingRollPlayerIdRef.current = null;
    pendingRollRemoteRef.current = false;
    setIsRolling(false);
    setIsMoving(false);
    setUnreadChatCount(0);
    setSelectedPlayerId(null);
    setHostPlayerId(null);
    setGamePhase("YOUR TURN");
    updateBrowserUrlWithRoom(null);
    setInviteCode(null);
    setJoinCode("");
  };

  useEffect(() => {
    const newSocket = io(SOCKET_URL, {
      transports: ["websocket", "polling"],
      reconnectionAttempts: 8,
      timeout: 4000,
    });
    socketRef.current = newSocket;

    const handleConnect = () => {
      setIsConnected(true);
      setConnectionLabel("Connected • Choose a room");

      // Connection cycle counter distinguishing each discrete connection / reconnect
      const currentConnectCycle = ++connectCycleRef.current;

      // (Re)start the periodic drift-correction heartbeat in one clearly defined
      // lifecycle location. Ensure any previous interval is cleared first.
      if (syncIntervalRef.current !== null) {
        window.clearInterval(syncIntervalRef.current);
        syncIntervalRef.current = null;
      }
      syncIntervalRef.current = window.setInterval(() => {
        if (isConnectedRef.current && socketRoomRef.current) {
          newSocket.emit("game:request-sync");
        }
      }, 15000);

      // If we already hold a session token for the room we were in, ask the
      // server to rebind this new socket to our existing player record. If the
      // server doesn't recognise it we simply stay in the lobby (the server
      // replies ok:false) and the user can join normally.
      const currentRoom = socketRoomRef.current;
      const token = currentRoom ? loadSessionToken(currentRoom) : null;
      if (currentRoom && token) {
        const handshakeKey = `${currentConnectCycle}:${currentRoom}:${token}`;
        newSocket.emit(
          "player:rejoin",
          { roomId: currentRoom, token },
          (res: { ok: boolean; roomId?: string; token?: string; rejoined?: boolean; error?: string; reason?: string; role?: "host" | "guest"; playerState?: PlayerRestoreState }) => {
            setIsRestoringSession(false);
            if (!res || !res.ok) {
              // The room is gone (its last player left, ending the session) or the
              // token expired. Forget the stale room + token and return to a
              // completely fresh state so the user starts over.
              clearSessionToken(currentRoom);
              try {
                window.localStorage.removeItem(LAST_ROOM_KEY);
              } catch {
                // ignore
              }
              resetToFreshSession();
              setConnectionLabel("Connected • Choose a room");
            } else {
              if (res.roomId) setRoomId(res.roomId);
              if (res.role) setRoomRole(res.role);
              // The ack carries the same restore payload as room:joined; apply
              // it with the handshakeKey so state and log are restored exactly once.
              if (res.playerState) applyRestoredState(res.playerState, handshakeKey);
              setConnectionLabel("Connected • Rejoined room");
              updateBrowserUrlWithRoom(currentRoom);
              // Supplement (not replace) player:rejoin: the rejoin restores our
              // identity; a follow-up sync makes the board/ownership/turn state
              // match the server even if some broadcast was missed mid-session.
              newSocket.emit("game:request-sync");
            }
          }
        );
      } else if (currentRoom) {
        setIsRestoringSession(false);
        // We know the room but hold no token to rejoin with (e.g. the token was
        // cleared). player:rejoin is unavailable, so fall back to a plain sync
        // so the board still repaints from server truth.
        newSocket.emit("game:request-sync");
      } else {
        setIsRestoringSession(false);
      }
    };
    const handleDisconnect = () => {
      setIsConnected(false);
      setConnectionLabel("Offline");
      // Stop the sync heartbeat while offline — it would no-op anyway (gated on
      // isConnectedRef) but clearing it avoids a stray timer firing on reconnect
      // races; handleConnect restarts the flow and the next tick resumes.
      if (syncIntervalRef.current !== null) {
        window.clearInterval(syncIntervalRef.current);
        syncIntervalRef.current = null;
      }
    };

    newSocket.on("player:moved", (data: PlayerMovedEvent) => {
      const activeId = playersRef.current.find((p) => p.isCurrentPlayer)?.id ?? null;
      if (data.playerId === activeId) {
        if (typeof data.consecutiveDoubles === "number") setConsecutiveDoubles(data.consecutiveDoubles);
        if (typeof data.hasExtraTurn === "boolean") setHasExtraTurn(data.hasExtraTurn);
      }
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === data.playerId
            ? {
                ...p,
                position: data.position,
                money: data.money,
                ...(typeof data.inJail === "boolean" ? { inJail: data.inJail, jailTurns: data.jailTurns ?? p.jailTurns } : {}),
              }
            : p
        )
      );
    });
    // Server-authoritative two-player rent settlement. The server applied both
    // balances itself (the acting client can't broadcast the owner's seat), so we
    // just mirror the numbers it sends for the payer and the owner.
    newSocket.on("rent:paid", (data: RentPaidEvent) => {
      setPlayers((prev) =>
        prev.map((p) => {
          if (p.id === data.payerId) return { ...p, money: data.payerMoney, isBankrupt: data.isBankrupt ?? p.isBankrupt };
          if (p.id === data.ownerId) return { ...p, money: data.ownerMoney };
          return p;
        })
      );
      if (data.propertyOwnership) {
        setPropertyOwnership(data.propertyOwnership);
      }
      if (data.propertyHouses) {
        setPropertyHouses(data.propertyHouses);
      }
    });
    // Server-authoritative position swap (Surprise card). Apply both players'
    // new positions from the server's single broadcast.
    newSocket.on("players:swapped", (data: PlayersSwappedEvent) => {
      setPlayers((prev) =>
        prev.map((p) => {
          if (p.id === data.playerId) return { ...p, position: data.playerPosition };
          if (p.id === data.targetId) return { ...p, position: data.targetPosition };
          return p;
        })
      );
    });
    // Server-authoritative PUBLIC card outcome for non-drawing peers.
    // Never reveals private card details or opens buy/claim/card modals.
    newSocket.on("card:drawn", (data: CardDrawnEvent) => {
      if (!data || !data.ok) return;
      applyServerCardOutcomeRef.current(data, "card:drawn");
    });
    // Server-targeted PRIVATE card details specifically for the drawing player.
    newSocket.on("card:details", (data: CardDrawnEvent) => {
      if (!data || !data.ok) return;
      applyServerCardOutcomeRef.current(data, "card:details");
    });
    // Server-authoritative bail payment. When a peer pays bail, update their
    // money, clear their inJail status, and trigger the jailbreak animation.
    newSocket.on("jail:bail-paid", (data: JailBailPaidEvent) => {
      if (!data || typeof data.playerId !== "number") return;
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === data.playerId
            ? { ...p, inJail: false, jailTurns: 0, money: data.money }
            : p
        )
      );
      collectToRestHouse(data.bail || 100);
      triggerJailBreak(data.playerId);
      const peer = playersRef.current.find((p) => p.id === data.playerId);
      addLog(`${peer?.name || `Player ${data.playerId}`} paid -$${data.bail} bail and was released from JAIL.`);
    });
    // Server-authoritative Get Out of Jail Free card usage. When a peer uses a
    // card, clear their inJail status, update their jailCards, and trigger the
    // jailbreak animation.
    newSocket.on("jail:card-used", (data: { playerId: number; inJail: boolean; jailTurns: number; jailCards: number }) => {
      if (!data || typeof data.playerId !== "number") return;
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === data.playerId
            ? { ...p, inJail: false, jailTurns: 0, jailCards: typeof data.jailCards === "number" ? data.jailCards : Math.max(0, (p.jailCards ?? 1) - 1) }
            : p
        )
      );
      triggerJailBreak(data.playerId);
      const peer = playersRef.current.find((p) => p.id === data.playerId);
      addLog(`🔓 ${peer?.name || `Player ${data.playerId}`} used a Get Out of Jail Free card and was released from JAIL.`);
    });
    newSocket.on("club:paid", (data: { playerId: number; fee: number; paid?: number; cardCount?: number; houseCount?: number; pot: number; money: number; isBankrupt?: boolean }) => {
      if (!data || typeof data.playerId !== "number") return;
      if (typeof data.pot === "number") setRestHousePot(data.pot);
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === data.playerId ? { ...p, money: data.money, mood: "flat", isBankrupt: data.isBankrupt ?? p.isBankrupt } : p
        )
      );
      const peer = playersRef.current.find((p) => p.id === data.playerId);
      const name = peer?.name || `Player ${data.playerId}`;
      if (data.fee <= 0) {
        addLog(`${name} visited CLUB — no fee.`);
      } else {
        addLog(`${name} paid -$${data.paid ?? data.fee} at CLUB (${data.cardCount ?? 0} card + ${data.houseCount ?? 0} houses).`);
      }
    });
    newSocket.on("rest-house:resolved", (data: { playerId: number; fee: number; payout: number; pot: number; money: number; isResting?: boolean }) => {
      if (!data || typeof data.playerId !== "number") return;
      if (typeof data.pot === "number") setRestHousePot(data.pot);
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === data.playerId ? { ...p, money: data.money, mood: "happy", isResting: data.isResting ?? true } : p
        )
      );
      const peer = playersRef.current.find((p) => p.id === data.playerId);
      const name = peer?.name || `Player ${data.playerId}`;
      if (data.payout > 0) {
        addLog(`${name} landed on REST HOUSE and collected +$${data.payout}.`);
      } else {
        addLog(`${name} landed on REST HOUSE and rests for one turn.`);
      }
    });
    newSocket.on("tax:paid", (data: { playerId: number; tileId?: number; amount: number; paid?: number; pot: number; money: number; isBankrupt?: boolean }) => {
      if (!data || typeof data.playerId !== "number") return;
      if (typeof data.pot === "number") setRestHousePot(data.pot);
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === data.playerId ? { ...p, money: data.money, mood: "flat", isBankrupt: data.isBankrupt ?? p.isBankrupt } : p
        )
      );
      const peer = playersRef.current.find((p) => p.id === data.playerId);
      const name = peer?.name || `Player ${data.playerId}`;
      addLog(`${name} paid -$${data.paid ?? data.amount} tax.`);
    });
    // Drift-correction safety net. The server replies to game:request-sync with
    // serializeRoomState(room), which is structurally compatible with the same
    // restore mapping a rejoin uses. We deliberately do NOT route this through
    // applyRestoredState (that would set isGameStarted and log a misleading
    // "Reconnected" line); applySyncState applies only the board/ownership/turn
    // slices and leaves our own identity untouched.
    newSocket.on("game:sync", (data: PlayerRestoreState) => {
      applySyncState(data);
    });
    // A roll happened. The server generates the dice and broadcasts the result to
    // EVERYONE, including the roller — so this handler must distinguish "this is
    // my own roll, I already started the animation from the ack" from "a peer
    // rolled, animate it for me".
    //
    // The `dice`/`total` in this payload are the SERVER's values; they are the
    // only dice the client ever sees now (rollDice no longer rolls locally).
    newSocket.on("player:rolled", (data: { playerId?: number; dice?: [number, number]; total?: number; seq?: number; isDoubles?: boolean; consecutiveDoubles?: number; hasExtraTurn?: boolean; speeding?: boolean; inJail?: boolean; jailTurns?: number }) => {
      if (!data || !Array.isArray(data.dice) || data.dice.length !== 2) return;
      const activeId = playersRef.current.find((p) => p.isCurrentPlayer)?.id ?? null;
      if (data.playerId === activeId) {
        if (typeof data.consecutiveDoubles === "number") setConsecutiveDoubles(data.consecutiveDoubles);
        if (typeof data.hasExtraTurn === "boolean") setHasExtraTurn(data.hasExtraTurn);
      }

      if (data.speeding) {
        const pId = data.playerId;
        const player = playersRef.current.find((p) => p.id === pId);
        const name = player?.name || `Player ${pId}`;
        addLog(`🚨 ${name} rolled 3 consecutive doubles! Sent straight to JAIL for speeding.`);
        setPlayers((prev) =>
          prev.map((p) =>
            p.id === pId ? { ...p, position: 10, inJail: true, jailTurns: 0, mood: "flat" } : p
          )
        );
        setIsRolling(false);
        isRollingRef.current = false;
        setIsMoving(false);
        setPendingMoveAck(false);
        setPendingCardDraw(false);
        setPendingRentDebt(null);
        setHasExtraTurn(false);
        setConsecutiveDoubles(0);
        pendingRollPlayerIdRef.current = null;
        if (pId === myPlayerIdRef.current) {
          setGamePhase("END TURN");
        }
        return;
      }

      // Our own roll: the ack already set the dice and triggered the animation,
      // so applying this echo would restart it. Ignore it.
      if (data.playerId === myPlayerIdRef.current) return;
      pendingRollPlayerIdRef.current = data.playerId ?? null;
      pendingRollRemoteRef.current = true;
      setDice([data.dice[0], data.dice[1]]);
      setRollTrigger((value) => value + 1);
      playSfx("diceRoll");
      isRollingRef.current = true;
      setIsRolling(true);
    });
    // Server-authoritative game start broadcast: transitions ALL clients
    // (host and guests) simultaneously from the lobby/settings screen into the
    // live match with the exact same initial turn order and locked settings.
    newSocket.on("game:started", (data: GameStartedPayload) => {
      applyGameStartedRef.current(data);
    });
    // The server owns turn order. When it advances, repaint the current-player
    // flag from the server's truth so every client agrees on whose turn it is,
    // and adopt the server's turn deadline for the countdown. This is the SAME
    // event whether the turn ended normally or the server forced it on a timeout,
    // so there's nothing to special-case here.
    newSocket.on("turn:changed", (data: { currentTurnPlayerId: number | null; turnDeadline?: number | null; consecutiveDoubles?: number; hasExtraTurn?: boolean; hasRolledThisTurn?: boolean }) => {
      if (!socketRoomRef.current) return;
      if (typeof data?.turnDeadline === "number") setTurnDeadline(data.turnDeadline);
      if (typeof data?.consecutiveDoubles === "number") setConsecutiveDoubles(data.consecutiveDoubles);
      else setConsecutiveDoubles(0);
      if (typeof data?.hasExtraTurn === "boolean") setHasExtraTurn(data.hasExtraTurn);
      else setHasExtraTurn(false);
      if (typeof data?.currentTurnPlayerId !== "number") return;

      // Always cancel any in-flight remote peer movement animation so a peer's
      // stale walk timer can NEVER bleed into the next player's turn.
      if (remoteMoveTimeoutRef.current !== null) {
        window.clearTimeout(remoteMoveTimeoutRef.current);
        remoteMoveTimeoutRef.current = null;
      }

      const prevTurnPlayerId = playersRef.current.find((p) => p.isCurrentPlayer)?.id ?? null;
      const isSameActivePlayerMidRoll =
        data.currentTurnPlayerId === myPlayerIdRef.current &&
        data.currentTurnPlayerId === prevTurnPlayerId &&
        (isRollingRef.current || isMovingRef.current);

      if (!isSameActivePlayerMidRoll) {
        if (moveTimeoutRef.current !== null) {
          window.clearTimeout(moveTimeoutRef.current);
          moveTimeoutRef.current = null;
        }
        pendingRollPlayerIdRef.current = null;
        pendingRollRemoteRef.current = false;
        setHasRolledThisTurn(Boolean(data?.hasRolledThisTurn));
        setGamePhase("YOUR TURN");
        isRollingRef.current = false;
        setIsRolling(false);
        isMovingRef.current = false;
        setIsMoving(false);
        setPendingMoveAck(false);
        setPendingCardDraw(false);
        setPendingRentDebt(null);
        setPrivateCardModal(null);
        setShowPrivateCardPopup(false);
      }
      if (data.currentTurnPlayerId !== myPlayerIdRef.current) {
        setActiveModal(null);
      }

      setPlayers((prev) => {
        return prev.map((p) => ({ ...p, isCurrentPlayer: p.id === data.currentTurnPlayerId }));
      });
    });
    // The server's authoritative game-over. Reuses the EXISTING `winner` state
    // and overlay rather than adding a second win UI — the local
    // last-player-standing check still runs for instant feedback, and this
    // confirms/corrects it from the server's ruling.
    newSocket.on("game:over", (data: { winnerId?: number | null; winnerName?: string | null; reason?: string }) => {
      if (!data || !socketRoomRef.current) return;
      // Clear persisted room/session immediately on game-over so refreshing the
      // browser directly from the Game Over screen lands cleanly on Create Room
      // instead of attempting to restore the finished game.
      const finishedRoom = socketRoomRef.current;
      clearSessionToken(finishedRoom);
      try {
        window.localStorage.removeItem(LAST_ROOM_KEY);
      } catch {
        // ignore
      }
      updateBrowserUrlWithRoom(null);

      // No winner: everyone else left the game. Still open the Game Over overlay
      // so the player has the New Game button to return to Create Room cleanly.
      if (data.winnerId === null || data.winnerId === undefined) {
        setWinner({
          id: 0,
          name: "No one",
          color: "#94a3b8",
          money: 0,
          position: 0,
          isBankrupt: false,
        } as Player);
        setGamePhase("END TURN");
        addLog("🏳️ Game over — no players left.");
        return;
      }
      if (typeof data.winnerId !== "number") return;
      const w = playersRef.current.find((p) => p.id === data.winnerId);
      setWinner(
        w
          ? { ...w, isBankrupt: false }
          : ({
              id: data.winnerId,
              name: data.winnerName || `Player ${data.winnerId}`,
              color: "#FFEB3B",
              money: 0,
              position: 0,
              isBankrupt: false,
            } as Player)
      );
      setGamePhase("END TURN");
      addLog(`🏆 GAME OVER — ${data.winnerName || `Player ${data.winnerId}`} wins (last player standing)!`);
    });
    // Server-forced elimination (e.g. a turn timeout). Apply it locally so the
    // eliminated player's board state clears for everyone, not just the server.
    newSocket.on("player:bankrupt", (data: { playerId: number; reason?: string; creditorId?: number | null }) => {
      if (!data || typeof data.playerId !== "number") return;
      const p = playersRef.current.find((x) => x.id === data.playerId);
      const pName = p?.name?.trim() || `Player ${data.playerId}`;
      if (data.reason === "timeout") {
        addLog(`⏰ TIME EXPIRED! ${pName} failed to play in time and is ELIMINATED!`);
      } else if (data.reason === "left") {
        addLog(`🚪 ${pName} left the game and is out.`);
      } else if (data.reason === "rent") {
        const creditor = playersRef.current.find((x) => x.id === data.creditorId);
        addLog(`${pName} went BANKRUPT — ${creditor?.name || `Player ${data.creditorId}`} seized their properties.`);
      } else if (data.reason === "vote-kick") {
        addLog(`🚨 ${pName} was vote-kicked out of the game!`);
      } else if (data.reason === "kicked") {
        addLog(`👢 ${pName} was kicked from the game.`);
      } else if (data.reason === "tax") {
        addLog(`${pName} went BANKRUPT on taxes — properties returned to the bank.`);
      } else if (data.reason === "club") {
        addLog(`${pName} went BANKRUPT on club fees — properties returned to the bank.`);
      }
      setPlayers((prev) =>
        prev.map((x) => (x.id === data.playerId ? { ...x, isBankrupt: true, money: 0, isCurrentPlayer: false } : x))
      );
      setPropertyOwnership((prev) => {
        const next = { ...prev };
        for (const [tileId, ownerId] of Object.entries(next)) {
          if (ownerId === data.playerId) {
            if (data.creditorId) {
              next[Number(tileId)] = data.creditorId;
            } else {
              delete next[Number(tileId)];
            }
          }
        }
        return next;
      });
      if (!data.creditorId) {
        setPropertyMortgaged((prev) => {
          const next = { ...prev };
          for (const [tileId, ownerId] of Object.entries(propertyOwnershipRef.current)) {
            if (ownerId === data.playerId) {
              delete next[Number(tileId)];
            }
          }
          return next;
        });
      }
      setPropertyHouses((prev) => {
        const next = { ...prev };
        for (const [tileId, ownerId] of Object.entries(propertyOwnershipRef.current)) {
          if (ownerId === data.playerId) {
            next[Number(tileId)] = 0;
          }
        }
        return next;
      });
      setKickVotes((prev) => {
        const next: Record<number, number[]> = {};
        for (const [key, voters] of Object.entries(prev)) {
          const tId = Number(key);
          if (tId === data.playerId) continue;
          const filtered = voters.filter((id) => id !== data.playerId);
          if (filtered.length > 0) next[tId] = filtered;
        }
        return next;
      });
      setSelectedPlayerId((prev) => (prev === data.playerId ? null : prev));
    });

    newSocket.on("player:kick-vote", (data: { targetId: number; voterId: number; voted: boolean; voters: number[]; voteCount: number; threshold: number; kickVotes?: Record<number, number[]> }) => {
      if (!data) return;
      if (data.kickVotes) {
        setKickVotes(data.kickVotes);
      } else if (typeof data.targetId === "number" && Array.isArray(data.voters)) {
        setKickVotes((prev) => ({ ...prev, [data.targetId]: data.voters }));
      }
      const voter = playersRef.current.find((p) => p.id === data.voterId);
      const target = playersRef.current.find((p) => p.id === data.targetId);
      const voterName = voter?.name || `Player ${data.voterId}`;
      const targetName = target?.name || `Player ${data.targetId}`;
      if (data.voted) {
        addLog(`🗳️ ${voterName} voted to kick ${targetName} (${data.voteCount}/${data.threshold})`);
      } else {
        addLog(`🗳️ ${voterName} withdrew vote to kick ${targetName} (${data.voteCount}/${data.threshold})`);
      }
    });

    newSocket.on("player:kicked", (data: { playerId: number; targetId?: number; kickedBy?: string | number; reason?: string; kickVotes?: Record<number, number[]> }) => {
      if (!data) return;
      const targetId = data.targetId ?? data.playerId;
      if (typeof targetId !== "number") return;
      const target = playersRef.current.find((p) => p.id === targetId);
      const targetName = target?.name || `Player ${targetId}`;
      addLog(`🚨 ${targetName} was removed from the game!`);
      if (data.kickVotes) {
        setKickVotes(data.kickVotes);
      } else {
        setKickVotes((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
      }
      declareBankruptcy(targetId);
    });
    newSocket.on("property:bought", (data: PropertyBoughtEvent) => {
      setPropertyOwnership((prev) => ({ ...prev, [data.tileId]: data.playerId }));
      // Mirror the buyer's spend on REMOTE clients — local buyers already
      // deducted locally, but peers only saw the tile change hands.
      if (typeof data.price === "number") {
        setPlayers((prev) => prev.map((p) => (p.id === data.playerId ? { ...p, money: p.money - data.price! } : p)));
      }
    });
    newSocket.on("house:upgraded", (data: HouseUpgradedEvent) => {
      setPropertyHouses((prev) => ({ ...prev, [data.tileId]: data.houses }));
      // Same fix for builds: peers must see the builder's balance drop too.
      if (typeof data.playerId === "number" && typeof data.cost === "number") {
        setPlayers((prev) => prev.map((p) => (p.id === data.playerId ? { ...p, money: p.money - data.cost! } : p)));
      }
    });

    newSocket.on("property:sold", (data: PropertySaleEvent) => {
      setPropertyOwnership((prev) => {
        const next = { ...prev };
        delete next[data.tileId];
        return next;
      });
      setPropertyHouses((prev) => ({ ...prev, [data.tileId]: data.houses }));
      setPropertyMortgaged((prev) => {
        const next = { ...prev };
        delete next[data.tileId];
        return next;
      });
      setPlayers((prev) => prev.map((p) => p.id === data.playerId ? { ...p, money: data.money } : p));
    });
    newSocket.on("property:mortgaged", (data: { tileId: number; playerId: number; mortgageValue: number; money: number; propertyMortgaged?: Record<number, boolean> }) => {
      if (data.propertyMortgaged) {
        setPropertyMortgaged(data.propertyMortgaged);
      } else {
        setPropertyMortgaged((prev) => ({ ...prev, [data.tileId]: true }));
      }
      setPlayers((prev) => prev.map((p) => p.id === data.playerId ? { ...p, money: data.money } : p));
    });
    newSocket.on("property:unmortgaged", (data: { tileId: number; playerId: number; unmortgageCost: number; money: number; propertyMortgaged?: Record<number, boolean> }) => {
      if (data.propertyMortgaged) {
        setPropertyMortgaged(data.propertyMortgaged);
      } else {
        setPropertyMortgaged((prev) => {
          const next = { ...prev };
          delete next[data.tileId];
          return next;
        });
      }
      setPlayers((prev) => prev.map((p) => p.id === data.playerId ? { ...p, money: data.money } : p));
    });
    newSocket.on("house:sold", (data: PropertySaleEvent) => {
      setPropertyHouses((prev) => ({ ...prev, [data.tileId]: data.houses }));
      setPlayers((prev) => prev.map((p) => p.id === data.playerId ? { ...p, money: data.money } : p));
    });

    newSocket.on("trade:created", (trade: TradeProposal) => {
      setTrades((prev) => [trade, ...prev.filter((t) => t.id !== trade.id)]);
      const sender = playersRef.current.find((p) => p.id === trade.initiatorId);
      const receiver = playersRef.current.find((p) => p.id === trade.targetId);
      addLog(`🤝 Trade proposed: ${sender?.name || "Player"} ➔ ${receiver?.name || "Player"}`);
    });

    newSocket.on("trade:updated", (trade: TradeProposal) => {
      setTrades((prev) => prev.map((t) => (t.id === trade.id ? trade : t)));
      const sender = playersRef.current.find((p) => p.id === trade.lastModifiedBy);
      addLog(`🔄 Trade counter-offer from ${sender?.name || "Player"}`);
    });

    newSocket.on("trade:accepted", (data: { trade: TradeProposal }) => {
      setTrades((prev) => prev.map((t) => (t.id === data.trade.id ? { ...t, status: "accepted" } : t)));
      const p1 = playersRef.current.find((p) => p.id === data.trade.initiatorId);
      const p2 = playersRef.current.find((p) => p.id === data.trade.targetId);
      if (p1 && p2) {
        const nextInitiatorMoney =
          typeof (data as { initiatorMoney?: number }).initiatorMoney === "number"
            ? (data as { initiatorMoney?: number }).initiatorMoney!
            : p1.money - data.trade.initiatorMoney + data.trade.targetMoney;
        const nextTargetMoney =
          typeof (data as { targetMoney?: number }).targetMoney === "number"
            ? (data as { targetMoney?: number }).targetMoney!
            : p2.money - data.trade.targetMoney + data.trade.initiatorMoney;
        setPlayers((prev) =>
          prev.map((p) => {
            if (p.id === p1.id) return { ...p, money: nextInitiatorMoney };
            if (p.id === p2.id) return { ...p, money: nextTargetMoney };
            return p;
          })
        );
        setPropertyOwnership((prev) => {
          const next = { ...prev };
          for (const id of data.trade.initiatorPropertyIds) next[id] = p2.id;
          for (const id of data.trade.targetPropertyIds) next[id] = p1.id;
          return next;
        });
        addLog(`🎉 Trade completed between ${p1.name} and ${p2.name}!`);
      }
    });

    newSocket.on("trade:rejected", (data: { tradeId: string }) => {
      setTrades((prev) => prev.map((t) => (t.id === data.tradeId ? { ...t, status: "rejected" } : t)));
      addLog("❌ Trade was declined.");
    });

    newSocket.on("trade:cancelled", (data: { tradeId: string }) => {
      setTrades((prev) => prev.filter((t) => t.id !== data.tradeId));
      addLog("🗑️ Trade was cancelled.");
    });

    newSocket.on("chat:message", (msg: ChatMessage) => {
      const senderMatch = playersRef.current.find((p) => p.id === msg.senderId);
      const normalizedMsg: ChatMessage = {
        ...msg,
        senderColor: msg.senderColor || senderMatch?.color || "#a855f7",
        timestamp:
          msg.timestamp ||
          new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      };
      let wasExisting = false;
      setChatMessages((prev) => {
        if (prev.some((m) => m.id === normalizedMsg.id)) {
          wasExisting = true;
          return prev.map((m) => (m.id === normalizedMsg.id ? normalizedMsg : m));
        }
        return [...prev, normalizedMsg];
      });
      if (!wasExisting && !isChatOpenRef.current && msg.senderId !== myPlayerIdRef.current) {
        setUnreadChatCount((prev) => prev + 1);
      }
    });

    newSocket.on("auction:start", (data: { auction: AuctionState }) => {
      setActiveAuction(data.auction);
      setActiveModal(null);
      setPrivateCardModal(null);
      setShowPrivateCardPopup(false);
      const tile = BOARD_TILES.find((t) => t.id === data.auction.tileId);
      addLog(`🔨 AUCTION STARTED for ${tile?.name || "property"}! Bidding starts at $2.`);
    });

    newSocket.on("auction:bid", (data: { auction: AuctionState }) => {
      setActiveAuction(data.auction);
      if (data.auction.highestBidderId === null) {
        return;
      }
      const bidder = playersRef.current.find((p) => p.id === data.auction.highestBidderId);
      const tile = BOARD_TILES.find((t) => t.id === data.auction.tileId);
      addLog(`🔨 ${bidder?.name || "Player"} bid $${data.auction.currentBid} on ${tile?.name || "property"}!`);
    });

    newSocket.on("auction:reopened", (data: {
      auction: AuctionState;
      previousLeaderId?: number;
      previousLeaderName?: string;
    }) => {
      setActiveAuction(data.auction);
      const prevLeader = playersRef.current.find((p) => p.id === data.previousLeaderId);
      const leaderName = data.previousLeaderName || prevLeader?.name || "Highest bidder";
      const tile = BOARD_TILES.find((t) => t.id === data.auction.tileId);
      addLog(`⚠️ ${leaderName} disconnected! Auction for ${tile?.name || "property"} has reopened.`);
    });

    newSocket.on("auction:pass", (data: { auction: AuctionState }) => {
      setActiveAuction(data.auction);
    });

    // Server-authoritative countdown: the room's 1s interval broadcasts the live
    // auction every tick, so the client just mirrors `timeLeft` instead of
    // running a second local clock that could drift from (or race) the server.
    newSocket.on("auction:tick", (data: { auction: AuctionState }) => {
      setActiveAuction(data.auction);
    });

    newSocket.on("auction:end", (data: {
      auction: AuctionState;
      winnerId?: number | null;
      tileId?: number;
      currentBid?: number;
      winnerMoney?: number | null;
      propertyOwnership?: Record<string, number>;
    }) => {
      if (data.propertyOwnership) {
        setPropertyOwnership(data.propertyOwnership);
      }

      const winnerId = data.winnerId !== undefined ? data.winnerId : data.auction?.highestBidderId;
      const tileId = data.tileId !== undefined ? data.tileId : data.auction?.tileId;
      const tile = BOARD_TILES.find((t) => t.id === tileId);

      if (winnerId !== null && winnerId !== undefined) {
        const winnerP = playersRef.current.find((p) => p.id === winnerId);
        // Authoritative winner money from server
        if (typeof data.winnerMoney === "number") {
          setPlayers((prev) =>
            prev.map((p) => (p.id === winnerId ? { ...p, money: data.winnerMoney! } : p))
          );
        } else if (winnerP && typeof data.currentBid === "number") {
          setPlayers((prev) =>
            prev.map((p) => (p.id === winnerId ? { ...p, money: p.money - data.currentBid! } : p))
          );
        }
        if (!data.propertyOwnership && tile) {
          setPropertyOwnership((prev) => ({ ...prev, [tile.id]: winnerId }));
        }
        const winningBid = typeof data.currentBid === "number" ? data.currentBid : data.auction?.currentBid;
        const winnerName = winnerP?.name || `Player ${winnerId}`;
        addLog(`🎉 AUCTION WON! ${winnerName} won ${tile?.name || "property"} for $${winningBid}!`);
      } else {
        // Handle no-sale settlements correctly
        addLog(`🔨 Auction for ${tile?.name || "property"} ended with no sale.`);
      }

      setActiveAuction(null);
    });

    // Room membership: the server is the source of truth for the code, the
    // host/guest role and how many peers are currently connected.
    newSocket.on("room:joined", (data: { roomId: string; role: "host" | "guest"; token?: string; connectedCount?: number; playerState?: PlayerRestoreState | null; state?: { players?: Player[]; isGameStarted?: boolean; maxPlayers?: number; settings?: RestoredRoomSettings; isGameOver?: boolean; winnerId?: number | null; currentTurnPlayerId?: number | null; turnDeadline?: number | null } }) => {
      setRoomId(data.roomId);
      setRoomRole(data.role);
      setPeerCount(data.connectedCount ?? 1);
      // Synchronize settings from authoritative room state if provided
      if (data.state?.settings) {
        const s = data.state.settings;
        if (typeof s.fastMode === "boolean") setFastMode(s.fastMode);
        if (s.restHouseMode === "pot" || s.restHouseMode === "rest") setRestHouseMode(s.restHouseMode);
        if (typeof s.enableTrading === "boolean") setEnableTrading(s.enableTrading);
        if (typeof s.enableMortgage === "boolean") setEnableMortgage(s.enableMortgage);
        if (typeof s.jailCollectsRent === "boolean") setJailCollectsRent(s.jailCollectsRent);
        if (typeof s.enableAuction === "boolean") setEnableAuction(s.enableAuction);
        if (typeof s.enableMovementCards === "boolean") setEnableMovementCards(s.enableMovementCards);
      }
      // The server's roster snapshot rides along on `state`. Applying it FIRST is
      // what makes a late joiner see colours and names already taken — without
      // this, someone who joins after the host picked a colour would be shown a
      // fully-available palette until the next room:players broadcast.
      const turnId = typeof data.state?.currentTurnPlayerId === "number" ? data.state.currentTurnPlayerId : null;
      if (Array.isArray(data.state?.players)) {
        setPlayers((prev) => {
          const merged = mergeServerRoster(data.state!.players!, prev);
          return turnId !== null ? merged.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })) : merged;
        });
      } else if (turnId !== null) {
        setPlayers((prev) => prev.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })));
      }
      if (typeof (data.state as { consecutiveDoubles?: number })?.consecutiveDoubles === "number") {
        setConsecutiveDoubles((data.state as { consecutiveDoubles?: number }).consecutiveDoubles!);
      }
      if (typeof (data.state as { hasExtraTurn?: boolean })?.hasExtraTurn === "boolean") {
        setHasExtraTurn((data.state as { hasExtraTurn?: boolean }).hasExtraTurn!);
      }
      if (typeof data.state?.isGameStarted === "boolean") {
        setServerGameStarted(data.state.isGameStarted);
        if (data.state.isGameStarted) {
          isGameStartedRef.current = true;
          setIsGameStarted(true);
        }
      }
      if (typeof data.state?.maxPlayers === "number") setMaxPlayers(data.state.maxPlayers);
      if (typeof (data.state as { hostPlayerId?: number | null })?.hostPlayerId === "number") {
        setHostPlayerId((data.state as { hostPlayerId?: number | null }).hostPlayerId!);
      } else if (data.role === "host" && myPlayerIdRef.current !== null) {
        setHostPlayerId(myPlayerIdRef.current);
      }
      if (typeof data.state?.turnDeadline === "number") setTurnDeadline(data.state.turnDeadline);
      // Persist the server-issued session token keyed by room code so a refresh
      // can rejoin the same player instead of becoming a stranger.
      if (data.token) saveSessionToken(data.roomId, data.token);
      rememberLastRoom(data.roomId);
      updateBrowserUrlWithRoom(data.roomId);
      // On a rejoin the server also hands back this player's live state —
      // repaint the board from it rather than keeping the blank defaults.
      // Deduplicate against the player:rejoin ack callback for this same handshake.
      if (data.playerState) {
        const handshakeKey = `${connectCycleRef.current}:${data.roomId}:${data.token || ""}`;
        applyRestoredState(data.playerState, handshakeKey);
      }
      // Complete the identity handshake: tell the server which seat this socket
      // controls, tied to the session token. The server verifies the token owns
      // the seat, so this can't be used to impersonate another player. Without
      // this the server refuses every turn-gated action from this socket.
      const seat = data.playerState?.me?.id ?? (data.role === "host" ? 1 : undefined);
      if (data.token) {
        newSocket.emit(
          "player:identify",
          { roomId: data.roomId, token: data.token, ...(seat !== undefined ? { playerId: seat } : {}), name: entryNameRef.current || undefined },
          (res: { ok: boolean; playerId?: number; currentTurnPlayerId?: number | null; turnDeadline?: number | null; name?: string; color?: string | null; error?: string }) => {
            if (res && res.ok && typeof res.turnDeadline === "number") setTurnDeadline(res.turnDeadline);
            // The identify ack is where a FRESH (non-rejoin) client learns which
            // seat it holds — a rejoin already knows it from playerState.me.id.
            if (res && res.ok && typeof res.playerId === "number") updateMyPlayerId(res.playerId);
            if (res && res.ok && typeof res.currentTurnPlayerId === "number") {
              setPlayers((prev) => prev.map((p) => ({ ...p, isCurrentPlayer: p.id === res.currentTurnPlayerId })));
            }
            // Adopt the seat's own name/colour from the server so a refresh
            // mid-lobby repaints exactly what this player had chosen.
            if (res && res.ok && res.name) {
              setEntryName((prev) => prev || res.name || "");
            }
            if (res && res.ok) {
              setMyColor((prev) => (res.color !== undefined ? res.color : prev));
              if (res.color) {
                setHasEnteredGame(true);
              }
            }
          }
        );
      }
    });

    // The lobby roster, broadcast whenever ANY player changes their name or
    // colour. This is the single live source for "who has what" — every client
    // re-renders its picker from it, which is how a swatch greys out the instant
    // someone else claims it. It also carries isGameStarted, so the lock arrives
    // from the server rather than being inferred locally.
    newSocket.on("room:players", (data: { players?: Player[]; hostPlayerId?: number | null; isGameStarted?: boolean; maxPlayers?: number; settings?: RestoredRoomSettings; isGameOver?: boolean; winnerId?: number | null; currentTurnPlayerId?: number | null; turnDeadline?: number | null }) => {
      if (!socketRoomRef.current) return;
      if (typeof data?.hostPlayerId === "number") {
        setHostPlayerId(data.hostPlayerId);
        if (myPlayerIdRef.current !== null) {
          setRoomRole(data.hostPlayerId === myPlayerIdRef.current ? "host" : "guest");
        }
      }
      if (typeof data?.maxPlayers === "number") setMaxPlayers(data.maxPlayers);
      if (data?.settings) {
        const s = data.settings;
        if (typeof s.fastMode === "boolean") setFastMode(s.fastMode);
        if (s.restHouseMode === "pot" || s.restHouseMode === "rest") setRestHouseMode(s.restHouseMode);
        if (typeof s.enableTrading === "boolean") setEnableTrading(s.enableTrading);
        if (typeof s.enableMortgage === "boolean") setEnableMortgage(s.enableMortgage);
        if (typeof s.jailCollectsRent === "boolean") setJailCollectsRent(s.jailCollectsRent);
        if (typeof s.enableAuction === "boolean") setEnableAuction(s.enableAuction);
        if (typeof s.enableMovementCards === "boolean") setEnableMovementCards(s.enableMovementCards);
      }
      if (typeof data?.isGameStarted === "boolean") {
        setServerGameStarted(data.isGameStarted);
        if (data.isGameStarted) {
          isGameStartedRef.current = true;
          setIsGameStarted(true);
        }
      }
      if (typeof data?.turnDeadline === "number") setTurnDeadline(data.turnDeadline);
      const turnId = typeof data?.currentTurnPlayerId === "number" ? data.currentTurnPlayerId : null;
      if (Array.isArray(data?.players)) {
        setPlayers((prev) => {
          const merged = mergeServerRoster(data.players!, prev);
          return turnId !== null ? merged.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })) : merged;
        });
      } else if (turnId !== null) {
        setPlayers((prev) => prev.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })));
      }
      if (typeof (data as { consecutiveDoubles?: number })?.consecutiveDoubles === "number") {
        setConsecutiveDoubles((data as { consecutiveDoubles?: number }).consecutiveDoubles!);
      }
      if (typeof (data as { hasExtraTurn?: boolean })?.hasExtraTurn === "boolean") {
        setHasExtraTurn((data as { hasExtraTurn?: boolean }).hasExtraTurn!);
      }

      // Track OUR colour from the same broadcast: if another client took a
      // colour, or the server rejected ours, `myColor` follows the server.
      const me = myPlayerIdRef.current;
      const mine = Array.isArray(data?.players) ? data.players.find((p) => p.id === me) : undefined;
      if (mine) {
        setMyColor(mine.color ?? null);
        if (mine.color) {
          setHasEnteredGame(true);
        }
      }
    });
    newSocket.on("room:settings", (data: { settings?: RestoredRoomSettings }) => {
      if (data?.settings) {
        const s = data.settings;
        if (typeof s.fastMode === "boolean") setFastMode(s.fastMode);
        if (s.restHouseMode === "pot" || s.restHouseMode === "rest") setRestHouseMode(s.restHouseMode);
        if (typeof s.enableTrading === "boolean") setEnableTrading(s.enableTrading);
        if (typeof s.enableMortgage === "boolean") setEnableMortgage(s.enableMortgage);
        if (typeof s.jailCollectsRent === "boolean") setJailCollectsRent(s.jailCollectsRent);
        if (typeof s.enableAuction === "boolean") setEnableAuction(s.enableAuction);
        if (typeof s.enableMovementCards === "boolean") setEnableMovementCards(s.enableMovementCards);
      }
    });

    newSocket.on("room:left", (data?: { roomId?: string | null }) => {
      // Ignore a delayed room:left from a previous room if the player has already
      // created or joined a fresh room immediately after clicking New Game.
      if (socketRoomRef.current && data?.roomId && socketRoomRef.current !== data.roomId) {
        return;
      }
      setRoomId(null);
      setRoomRole(null);
      setPeerCount(1);
    });
    newSocket.on("room:peer-joined", (data: { connectedCount?: number }) => {
      setPeerCount(data.connectedCount ?? 1);
    });
    newSocket.on("room:peer-left", (data: { connectedCount?: number }) => {
      setPeerCount(data.connectedCount ?? 1);
    });
    newSocket.on("room:error", (err: { error?: string }) => {
      setLobbyError(err?.error || "Room error.");
      setLobbyBusy(false);
    });

    // ===== SOUND EFFECTS: synchronised + de-duplicated =====
    // Rule: the SERVER's events drive what other players hear, and the actor hears
    // their own successful action through the emit ack (many broadcasts go to
    // peers only). Every sound carries a logical `key`, so an event that reaches a
    // client twice (ack + broadcast, replay after reconnect) plays exactly once.
    type Evt = Record<string, unknown> | null | undefined;
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");
    const isMe = (id: unknown): boolean => num(id) !== null && num(id) === myPlayerIdRef.current;
    const meKey = () => str(myPlayerIdRef.current);
    const aucKey = (e: Evt) => {
      const a = e?.auction as Evt;
      return `${str(a?.id)}:${str(a?.currentBid)}`;
    };

    const releaseMine = () => playSfx("release", { key: `release:${meKey()}` });
    const LOCAL_ACK_SFX: Record<string, (res: Evt, payload: Evt) => void> = {
      "property:bought": (_r, p) => playSfx("buy", { key: `buy:${str(p?.tileId)}` }),
      "house:upgraded": (_r, p) => playSfx("build", { key: `build:${str(p?.tileId)}:${str(p?.houses)}` }),
      "trade:created": (_r, p) => playSfx("tradeOffer", { key: `trade:${str(p?.id)}`, soft: 0.8 }),
      "trade:accepted": (_r, p) => playSfx("tradeDone", { key: `tradedone:${str((p?.trade as Evt)?.id)}` }),
      "trade:rejected": (_r, p) => playSfx("tradeDecline", { key: `tradeno:${str(p?.tradeId)}` }),
      "jail:pay-bail": releaseMine,
      "jail:use-card": releaseMine,
      "club:pay": (r) => {
        if ((num(r?.fee) ?? 0) > 0) playSfx("pay", { key: `fee:${meKey()}:club` });
      },
      "tax:pay": () => playSfx("tax", { key: `fee:${meKey()}:tax` }),
      "rest-house:resolve": (r) => {
        if ((num(r?.payout) ?? 0) > 0) playSfx("receive", { key: `fee:${meKey()}:rest` });
      },
      "rent:paid": (r, p) => {
        if (r?.alreadySettled) return;
        playSfx("pay", { key: `rent:${str(p?.tileId)}:${str(p?.payerId)}` });
      },
      "auction:start": (_r, p) => playSfx("auctionStart", { key: `aucstart:${str((p?.auction as Evt)?.id)}` }),
      "auction:bid": (_r, p) => playSfx("bid", { key: `bid:${aucKey(p)}` }),
    };
    LOCAL_ACK_SFX["tile:club"] = LOCAL_ACK_SFX["club:pay"];
    LOCAL_ACK_SFX["tile:tax"] = LOCAL_ACK_SFX["tax:pay"];
    LOCAL_ACK_SFX["rest-house:collect"] = LOCAL_ACK_SFX["rest-house:resolve"];
    LOCAL_ACK_SFX["tile:rest-house"] = LOCAL_ACK_SFX["rest-house:resolve"];

    // Wrap emit so a SUCCESSFUL ack plays the actor's sound. The caller's own ack
    // still runs, untouched and unconditionally, so audio can never alter gameplay.
    const rawEmit = newSocket.emit.bind(newSocket) as unknown as (...a: unknown[]) => unknown;
    newSocket.emit = ((event: string, ...args: unknown[]) => {
      const handler = LOCAL_ACK_SFX[event];
      if (!handler) return rawEmit(event, ...args);
      const last = args[args.length - 1];
      const userAck = typeof last === "function" ? (last as (r: unknown) => void) : null;
      const rest = userAck ? args.slice(0, -1) : args;
      const payload = rest[0] as Evt;
      return rawEmit(event, ...rest, (res: unknown) => {
        try {
          const r = res as Evt;
          if (r && r.ok === true) handler(r, payload);
        } catch {
          // sound must never break an action
        }
        if (userAck) userAck(res);
      });
    }) as unknown as typeof newSocket.emit;

    newSocket.on("property:bought", (d: Evt) =>
      playSfx("buy", { key: `buy:${str(d?.tileId)}`, soft: isMe(d?.playerId) ? 1 : 0.7 })
    );
    newSocket.on("house:upgraded", (d: Evt) =>
      playSfx("build", { key: `build:${str(d?.tileId)}:${str(d?.houses)}`, soft: 0.8 })
    );
    newSocket.on("house:sold", (d: Evt) => playSfx("sell", { key: `hsold:${str(d?.tileId)}:${str(d?.houses)}` }));
    newSocket.on("property:sold", (d: Evt) => playSfx("sell", { key: `psold:${str(d?.tileId)}` }));
    newSocket.on("property:mortgaged", (d: Evt) => playSfx("mortgage", { key: `mort:${str(d?.tileId)}` }));
    newSocket.on("property:unmortgaged", (d: Evt) => playSfx("unmortgage", { key: `unmort:${str(d?.tileId)}` }));
    newSocket.on("rent:paid", (d: Evt) => {
      if (!d || d.alreadySettled) return;
      const tile = str(d.tileId);
      const payer = str(d.payerId);
      if (isMe(d.ownerId)) playSfx("receive", { key: `rentin:${tile}:${payer}` });
      else if (isMe(d.payerId)) playSfx("pay", { key: `rent:${tile}:${payer}` });
      else playSfx("pay", { key: `rent:${tile}:${payer}`, soft: 0.5 });
    });
    newSocket.on("club:paid", (d: Evt) => {
      if ((num(d?.fee) ?? 0) > 0) {
        playSfx("pay", { key: `fee:${str(d?.playerId)}:club`, soft: isMe(d?.playerId) ? 1 : 0.5 });
      }
    });
    newSocket.on("tax:paid", (d: Evt) =>
      playSfx("tax", { key: `fee:${str(d?.playerId)}:tax`, soft: isMe(d?.playerId) ? 1 : 0.5 })
    );
    newSocket.on("rest-house:resolved", (d: Evt) => {
      if ((num(d?.payout) ?? 0) > 0) {
        playSfx("receive", { key: `fee:${str(d?.playerId)}:rest`, soft: isMe(d?.playerId) ? 1 : 0.5 });
      }
    });
    // Cards: the draw sound plays for everyone; the good/bad outcome follows it.
    const onCard = (d: Evt) => {
      if (!d || d.ok === false) return;
      const id = `${str(d.playerId)}:${str(d.actionId)}`;
      const mine = isMe(d.playerId);
      playSfx("cardDraw", { key: `card:${id}`, soft: mine ? 1 : 0.6 });
      const delta = num(d.cardMoneyDelta) ?? 0;
      if (delta !== 0) {
        window.setTimeout(() => {
          playSfx(delta > 0 ? "cardGood" : "cardBad", { key: `cardres:${id}`, soft: mine ? 1 : 0.5 });
        }, 450);
      }
    };
    newSocket.on("card:drawn", onCard);
    newSocket.on("card:details", onCard);
    newSocket.on("auction:start", (d: Evt) => playSfx("auctionStart", { key: `aucstart:${str((d?.auction as Evt)?.id)}` }));
    newSocket.on("auction:bid", (d: Evt) => playSfx("bid", { key: `bid:${aucKey(d)}` }));
    newSocket.on("auction:end", (d: Evt) => {
      const aucId = str((d?.auction as Evt)?.id);
      const winner = num(d?.winnerId);
      if (winner === null) playSfx("notify", { key: `aucend:${aucId}` });
      else playSfx("auctionWin", { key: `aucend:${aucId}`, soft: isMe(winner) ? 1 : 0.6 });
    });
    newSocket.on("trade:created", (d: Evt) =>
      playSfx("tradeOffer", { key: `trade:${str(d?.id)}`, soft: isMe(d?.targetId) ? 1 : 0.5 })
    );
    newSocket.on("trade:accepted", (d: Evt) => playSfx("tradeDone", { key: `tradedone:${str((d?.trade as Evt)?.id)}` }));
    newSocket.on("trade:rejected", (d: Evt) => playSfx("tradeDecline", { key: `tradeno:${str(d?.tradeId)}` }));
    newSocket.on("jail:bail-paid", (d: Evt) => playSfx("release", { key: `release:${str(d?.playerId)}` }));
    newSocket.on("jail:card-used", (d: Evt) => playSfx("release", { key: `release:${str(d?.playerId)}` }));
    newSocket.on("player:bankrupt", (d: Evt) => playSfx("bankrupt", { key: `bankrupt:${str(d?.playerId)}` }));
    newSocket.on("game:over", (d: Evt) => {
      const winner = num(d?.winnerId);
      playSfx(winner !== null && isMe(winner) ? "victory" : "gameOver", { key: "gameover" });
    });
    newSocket.on("game:started", () => playSfx("gameStart", { key: "gamestart" }));
    newSocket.on("room:joined", (d: Evt) => {
      lastSoundTurn = null;
      playSfx("join", { key: `joined:${str(d?.roomId)}` });
    });
    newSocket.on("room:peer-joined", (d: Evt) => playSfx("join", { key: `peer:${str(d?.socketId)}:${str(d?.connectedCount)}`, soft: 0.5 }));
    newSocket.on("room:left", () => {
      lastSoundTurn = null;
    });
    newSocket.on("room:returned-to-lobby", (data: { roomId?: string; triggeredBy?: number; state?: PlayerRestoreState }) => {
      if (!socketRoomRef.current) return;
      const activeRoom = data?.roomId || socketRoomRef.current;
      // Re-persist the room/token since game:over cleared them — refreshing in
      // the returned lobby must restore this lobby cleanly.
      if (sessionTokenRef.current) saveSessionToken(activeRoom, sessionTokenRef.current);
      rememberLastRoom(activeRoom);
      updateBrowserUrlWithRoom(activeRoom);

      // Wipe all game-specific state while preserving roomId, player identities, and color.
      if (moveTimeoutRef.current !== null) {
        window.clearTimeout(moveTimeoutRef.current);
        moveTimeoutRef.current = null;
      }
      if (remoteMoveTimeoutRef.current !== null) {
        window.clearTimeout(remoteMoveTimeoutRef.current);
        remoteMoveTimeoutRef.current = null;
      }
      processedCardActionsRef.current.clear();
      pendingRollPlayerIdRef.current = null;
      pendingRollRemoteRef.current = false;
      lastSoundTurn = null;

      setWinner(null);
      isGameStartedRef.current = false;
      setIsGameStarted(false);
      setServerGameStarted(false);
      setIsStartingGame(false);
      isRollingRef.current = false;
      isMovingRef.current = false;
      setIsRolling(false);
      setIsMoving(false);
      setGamePhase("YOUR TURN");
      setConsecutiveDoubles(0);
      setHasExtraTurn(false);
      setHasRolledThisTurn(false);
      setHasSkillCard(true);
      setPropertyOwnership({});
      setPropertyHouses({});
      setPropertyMortgaged({});
      setTrades([]);
      setActiveAuction(null);
      setKickVotes({});
      setRestHousePot(0);
      setTurnDeadline(null);
      setActiveModal(null);
      setPrivateCardModal(null);
      setShowPrivateCardPopup(false);
      setSpecialModal(null);
      setShowBankruptModal(false);
      setBankruptCandidateId(null);
      setShowCardSelector(false);
      setSelectedCardValue(null);
      setPendingMoveAck(false);
      setPendingCardDraw(false);
      setPendingRentDebt(null);
      setSelectedPlayerId(null);

      const s = data?.state;
      if (s && Array.isArray(s.players)) {
        const turnId = typeof s.currentTurnPlayerId === "number" ? s.currentTurnPlayerId : null;
        setPlayers((prev) => {
          const merged = mergeServerRoster(s.players as Player[], prev);
          return turnId !== null ? merged.map((p) => ({ ...p, isCurrentPlayer: p.id === turnId })) : merged;
        });
      }
      if (typeof (s as { hostPlayerId?: number | null })?.hostPlayerId === "number") {
        const hId = (s as { hostPlayerId?: number | null }).hostPlayerId!;
        setHostPlayerId(hId);
        if (myPlayerIdRef.current !== null) {
          setRoomRole(hId === myPlayerIdRef.current ? "host" : "guest");
        }
      }
      setActionLog(["Returned to room lobby — ready to start a new game!"]);
      playSfx("newGame", { key: `lobby:${activeRoom}` });
    });
    newSocket.on("room:error", () => playSfx("error"));
    newSocket.on("chat:message", (d: Evt) => {
      if (!isMe(d?.senderId)) playSfx("chat");
    });
    // Turn changes: only when the active player actually CHANGES (an extra roll
    // re-broadcasts the same player and must stay silent).
    let lastSoundTurn: number | null = null;
    newSocket.on("turn:changed", (d: Evt) => {
      const id = num(d?.currentTurnPlayerId);
      if (id === null || id === lastSoundTurn) return;
      lastSoundTurn = id;
      playSfx(isMe(id) ? "turnYou" : "turnOther");
    });

    newSocket.on("connect", handleConnect);
    newSocket.on("disconnect", handleDisconnect);
    newSocket.on("connect_error", handleDisconnect);

    return () => {
      if (syncIntervalRef.current !== null) {
        window.clearInterval(syncIntervalRef.current);
        syncIntervalRef.current = null;
      }
      newSocket.removeAllListeners();
      newSocket.disconnect();
      if (socketRef.current === newSocket) {
        socketRef.current = null;
      }
    };
    // Intentionally runs ONCE for the life of the page: this effect owns the
    // socket connection itself. Re-running it whenever `addLog` or the restore
    // helpers change identity would tear down and rebuild the connection
    // mid-game, dropping the room and any in-flight state. The helpers are read
    // through stable useCallback identities, and the handlers that call them
    // close over the socket instance created here — so a re-run is never needed
    // and would only be harmful.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      if (moveTimeoutRef.current) window.clearTimeout(moveTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // With Auction ON, the unowned-ownable landing modal forces a choice
        // (Buy or Auction) and must NOT be dismissible with Escape. Every
        // other modal keeps its normal Escape-to-close behaviour, so we only
        // swallow the key when THIS modal is the mandatory one.
        //
        // IMPORTANT: this listener is registered once (deps []), so it closes
        // over the INITIAL render's values. We must read the CURRENT modal and
        // the CURRENT auction setting from their refs — reading `enableAuction`
        // or `activeModal` directly here would use their mount-time values and
        // wrongly block Escape even after Auction is switched OFF.
        if (mandatoryPropertyDecisionRef.current) {
          return;
        }
        setActiveModal(null);
        setPrivateCardModal(null);
        setShowPrivateCardPopup(false);
        setSpecialModal(null);
        setShowCardSelector(false);
        setSelectedCardValue(null);
        setIsVoteKickOpen(false);
        setShowBankruptModal(false);
        setActiveTradeModal(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    const handleFullscreenChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  };

  const handleCreateRoom = () => {
    const s = socketRef.current;
    if (!s) {
      setLobbyError("Not connected to the server yet. Please wait a moment.");
      return;
    }
    // The name is required to proceed — the button is disabled without one, and
    // this re-checks so a stray Enter key can't slip past.
    const name = entryName.trim().slice(0, PLAYER_NAME_MAX);
    if (!name) {
      setLobbyError("Enter your name first.");
      return;
    }
    setLobbyBusy(true);
    setLobbyError(null);
    // The name is bound to the player record server-side on this same call.
    s.emit("room:create", { name }, (res: { ok: boolean; roomId?: string; token?: string; error?: string }) => {
      setLobbyBusy(false);
      if (!res || !res.ok) {
        setLobbyError(res?.error || "Could not create a room.");
        return;
      }
      if (res.roomId && res.token) {
        saveSessionToken(res.roomId, res.token);
        rememberLastRoom(res.roomId);
        updateBrowserUrlWithRoom(res.roomId);
        setRoomId(res.roomId);
        setRoomRole("host");
      }
      savePlayerName(name);
      // Straight into the colour step — no colour is held yet. The picker is
      // shown because our own colour is still null, not because of a flag.
    });
  };

  const handleJoinRoom = useCallback(
    (e?: React.FormEvent, roomCodeOverride?: string, playerNameOverride?: string) => {
      if (e) e.preventDefault();
      const s = socketRef.current;
      if (!s) {
        setLobbyError("Not connected to the server yet. Please wait a moment.");
        return;
      }
      const wanted = (roomCodeOverride || joinCode).trim().toUpperCase();
      if (!wanted) {
        setLobbyError("Enter a room code to join.");
        return;
      }
      const name = (playerNameOverride || entryName).trim().slice(0, PLAYER_NAME_MAX);
      if (!name) {
        setLobbyError("Enter your name first.");
        return;
      }
      setLobbyBusy(true);
      setLobbyError(null);
      s.emit("room:join", { roomId: wanted, name }, (res: { ok: boolean; roomId?: string; token?: string; error?: string }) => {
        setLobbyBusy(false);
        if (!res || !res.ok) {
          setLobbyError(res?.error || `No room found with code ${wanted}.`);
          return;
        }
        if (res.roomId && res.token) {
          saveSessionToken(res.roomId, res.token);
          rememberLastRoom(res.roomId);
          updateBrowserUrlWithRoom(res.roomId);
          setRoomId(res.roomId);
          setRoomRole("guest");
        }
        savePlayerName(name);
        setInviteCode(null);
        setJoinCode("");
      });
    },
    [joinCode, entryName, updateBrowserUrlWithRoom]
  );

  // Stage a colour selection locally. Selecting a colour highlights it
  // but does NOT automatically enter the game or submit to the server yet.
  const handleSelectColor = (color: string) => {
    setColorError(null);
    setSelectedColor((prev) => (prev?.toLowerCase() === color.toLowerCase() ? null : color));
  };

  // Explicit confirmation via ENTER GAME. Submits the staged colour to the
  // server authoritative validation; on success, transitions to the game board.
  const handleEnterGame = () => {
    const s = socketRef.current;
    if (!s) {
      setColorError("Not connected to the server. Please wait a moment.");
      return;
    }
    const colorToConfirm = selectedColor || myColor;
    if (!colorToConfirm) {
      setColorError("Please select a colour first.");
      return;
    }
    // If the server has already confirmed our colour (e.g. from an existing seat),
    // enter immediately.
    if (myColor && myColor.toLowerCase() === colorToConfirm.toLowerCase()) {
      setHasEnteredGame(true);
      return;
    }

    setIsEnteringGame(true);
    setColorError(null);
    s.emit("player:set-color", { color: colorToConfirm }, (res: { ok: boolean; color?: string; code?: string; error?: string }) => {
      setIsEnteringGame(false);
      if (res && res.ok) {
        const confirmed = res.color || colorToConfirm;
        setMyColor(confirmed);
        setSelectedColor(confirmed);
        setHasEnteredGame(true);
        return;
      }
      setColorError(
        res?.code === "COLOR_ALREADY_SET"
          ? "Your colour is locked. Leave the room to choose a different one."
          : res?.error || "Could not take that colour."
      );
      setColorShake(colorToConfirm);
      window.setTimeout(() => setColorShake((c) => (c === colorToConfirm ? null : c)), 600);
    });
  };

  // The single path for renaming, used by BOTH the lobby picker and the in-game
  // settings panel so there is one implementation, not two.
  const commitName = (raw: string) => {
    const s = socketRef.current;
    const name = raw.trim().slice(0, PLAYER_NAME_MAX);
    if (!s || !name) return;
    s.emit("player:set-name", { name }, () => {
      // The roster comes back via room:players; nothing to reconcile here.
    });
  };

  // Which of the palette colours are already held by someone ELSE? Derived from
  // server state (players[].color), never from a local guess.
  //
  // Important: the local `players` array is pre-seeded with template players so
  // the board has tokens to render, and those templates each carry a colour. If
  // we counted those, every colour would look taken before anyone joined. So we
  // only count players the SERVER has actually created a seat for — flagged by
  // `hasSeat`, which the server sets on every real seat. (The raw sessionToken is
  // deliberately NOT sent to clients any more; it would let a peer hijack the
  // seat, so the server exposes this boolean instead.)
  //
  // A disconnected player keeps their seat (and therefore their colour) through
  // the reconnect grace window, since the server only drops the record on
  // teardown — so a colour stays reserved across a temporary disconnect.
  const takenColors = new Set(
    players
      .filter((p) => p.id !== myPlayerId && typeof p.color === "string" && p.color && p.hasSeat)
      .map((p) => (p.color as string).toLowerCase())
  );

  // Once the game is running the roster is frozen, matching the server's
  // player:set-name / player:set-color GAME_STARTED lock.
  const identityLocked = isGameStarted || serverGameStarted;

  // NAME locks earlier than colour: the moment the player has entered the room
  // (finished the lobby step). Mirrors the server's NAME_LOCKED rule so the UI
  // doesn't offer an edit the server would refuse anyway.
  const nameLocked = identityLocked || !!players.find((p) => p.id === myPlayerId)?.hasEntered;

  // Does THIS player still need to pick a colour, according to the SERVER's own
  // roster? This is the authority for whether the color selection screen is active.
  const mySeat = players.find((p) => p.id === myPlayerId);
  const needsColorPick = !!roomId && (!mySeat?.color || !hasEnteredGame);

  // The picker is DERIVED, not stored: `needsColorPick` is computed from our own
  // colour being null, so every path — create, join, rejoin, refresh, and a live
  // roster broadcast — reaches the same conclusion from the same data. There is
  // no effect to keep it in step and no flag that can go stale.

  // Wipe EVERY trace of the previous session so a new one genuinely starts from
  // the beginning. Used when a rejoin is refused (the room was ended because its
  // last player left, or the token expired) — the server has no record of us any
  // more, so leaving any of this state behind would leak the old game into the
  // new room (stale players, a colour we no longer own, a started-game flag).
  //
  // Declared ABOVE the socket effect (see earlier in this component), because
  // that effect calls it when a rejoin is refused. A `const` arrow function is
  // not hoisted, so defining it after the effect left the effect closing over a
  // binding that did not exist yet when the callback ran.

  const getInviteUrl = useCallback((code: string): string => {
    if (typeof window === "undefined") return "";
    return `${window.location.origin}/?room=${encodeURIComponent(code)}`;
  }, []);

  const handleCopyRoomCode = async () => {
    if (!roomId) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(roomId);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = roomId;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        const success = document.execCommand("copy");
        document.body.removeChild(textarea);
        if (!success) throw new Error("Copy failed");
      }
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1600);
    } catch {
      // Clipboard access can be blocked (insecure origin / denied permission).
      // The code is displayed on screen regardless, so this is non-fatal.
      setCopiedCode(false);
    }
  };

  const handleCopyInviteLink = async () => {
    if (!roomId) return;
    const url = getInviteUrl(roomId);
    if (!url) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = url;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        const success = document.execCommand("copy");
        document.body.removeChild(textarea);
        if (!success) throw new Error("Copy failed");
      }
      setCopiedLink(true);
      setCopyLinkFailed(false);
      window.setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      setCopyLinkFailed(true);
      setCopiedLink(false);
      window.setTimeout(() => setCopyLinkFailed(false), 2500);
    }
  };

  const handleLeaveRoom = () => {
    const activeRoom = roomId || socketRoomRef.current;
    const storedLastRoom = getStoredLastRoom();
    socketRef.current?.emit("room:leave");
    // Leaving on purpose forfeits the session — drop the stored token so a
    // later visit to the same code starts fresh instead of auto-rejoining.
    if (activeRoom) clearSessionToken(activeRoom);
    if (storedLastRoom && storedLastRoom !== activeRoom) clearSessionToken(storedLastRoom);
    try {
      window.localStorage.removeItem(LAST_ROOM_KEY);
    } catch {
      // ignore
    }
    // Full wipe, not a partial one: leaving ends this session, so the next room
    // must not inherit our old players/colour/game flags.
    resetToFreshSession();
    const savedName = getStoredPlayerName().slice(0, PLAYER_NAME_MAX);
    if (savedName) setEntryName(savedName);
    updateBrowserUrlWithRoom(null);
    setInviteCode(null);
    setConnectionLabel(isConnectedRef.current ? "Connected • Choose a room" : "Offline");
  };

  // Triggered by "RETURN TO MAIN SCREEN" on the Game Over overlay.
  // Leaves the finished room, wipes room/session/game state, and returns to Create Room.
  const handleNewGame = () => {
    playSfx("newGame");
    handleLeaveRoom();
  };

  // Triggered by "BACK TO SAME LOBBY" on the Game Over overlay.
  // Returns all players in this room to the original room lobby with all game
  // data reset while preserving the room code and player connections/identities.
  const handleReturnToLobby = () => {
    if (socketRef.current?.connected && roomId) {
      socketRef.current.emit("room:return-to-lobby", {}, (res: { ok?: boolean; error?: string } | null) => {
        if (res && res.ok === false) {
          addLog(`⚠️ Could not return to lobby: ${res.error || "Unknown error."}`);
        }
      });
      return;
    }
    // Offline fallback: reset local game state in-place.
    setWinner(null);
    isGameStartedRef.current = false;
    setIsGameStarted(false);
    setServerGameStarted(false);
    setPropertyOwnership({});
    setPropertyHouses({});
    setPropertyMortgaged({});
    setTrades([]);
    setActiveAuction(null);
    setRestHousePot(0);
    setPlayers(INITIAL_PLAYERS);
    setActionLog(["Returned to lobby — ready to start a new game!"]);
    playSfx("newGame");
  };

  // ===== SOUND: lifecycle hooks =====
  // 1) Autoplay policy: audio is only enabled after the player's first interaction.
  // 2) Every enabled button click gets a subtle UI click.
  useEffect(() => {
    const removeUnlock = installAudioUnlock();
    const onClick = (e: MouseEvent) => {
      const el = (e.target as HTMLElement | null)?.closest?.(
        "button, [role='button'], a[href]"
      ) as HTMLElement | null;
      if (!el) return;
      if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return;
      if (el.dataset.noSound !== undefined) return;
      playSfx("click");
    };
    document.addEventListener("click", onClick, true);
    return () => {
      removeUnlock();
      document.removeEventListener("click", onClick, true);
    };
  }, []);

  // Background music only while the player is actually in a room's game view.
  useEffect(() => {
    setMusicActive(Boolean(roomId) && hasEnteredGame);
    return () => setMusicActive(false);
  }, [roomId, hasEnteredGame]);

  // Jail entry/exit sounds are derived from the authoritative player state, so
  // EVERY client hears them regardless of how the player got there (3 doubles,
  // Go To Jail tile, card, bail, doubles escape...). Restores/reconnects are muted.
  const jailSoundArmedAtRef = useRef(0);
  const prevJailRef = useRef<Record<number, boolean>>({});
  useEffect(() => {
    jailSoundArmedAtRef.current = Date.now() + 2500;
    prevJailRef.current = {};
  }, [roomId]);
  useEffect(() => {
    const prev = prevJailRef.current;
    const next: Record<number, boolean> = {};
    const armed = Date.now() > jailSoundArmedAtRef.current;
    for (const p of players) {
      next[p.id] = Boolean(p.inJail);
      if (!armed || prev[p.id] === undefined) continue;
      if (!prev[p.id] && p.inJail) playSfx("jail", { key: `jail:${p.id}` });
      else if (prev[p.id] && !p.inJail) playSfx("release", { key: `release:${p.id}` });
    }
    prevJailRef.current = next;
  }, [players]);

  const collectToRestHouse = (amount: number) => {
    if (!enableRestHousePot || amount <= 0) return;
    setRestHousePot((prev) => prev + amount);
  };

  const getPlayerHouseCount = (playerId: number) =>
    Object.entries(propertyHouses).reduce((total, [tileId, houses]) => {
      if (propertyOwnership[Number(tileId)] === playerId) return total + Number(houses || 0);
      return total;
    }, 0);

  // Briefly flags a player as "breaking out" so their token plays the
  // jailBreak pop animation instead of the idle jail-rattle, right at the
  // moment they're released (doubles, bail, or the forced 3rd-turn release).
  const triggerJailBreak = (playerId: number) => {
    setEscapingIds((prev) => (prev.includes(playerId) ? prev : [...prev, playerId]));
    window.setTimeout(() => {
      setEscapingIds((prev) => prev.filter((id) => id !== playerId));
    }, 700);
  };

  // How many tiles of this SAME utility type (e.g. all "airport" tiles) does
  // this owner currently hold? Drives the tiered rent lookup below.
  const getUtilityOwnerCount = (type: string, ownerId: number) =>
    BOARD_TILES.filter((t) => t.type === type && propertyOwnership[t.id] === ownerId).length;

  const calculateUtilityRent = (tile: Tile, ownerId: number) => {
    const table = UTILITY_RENT_TABLE[tile.type];
    if (!table) return 0;
    const count = getUtilityOwnerCount(tile.type, ownerId);
    const tierIndex = Math.min(Math.max(count, 1), table.length) - 1;
    return table[tierIndex];
  };

  // Steps a player one tile at a time and resolves what they land on. Defaults to
  // the local current player, but accepts an explicit playerId so a REMOTE roll
  // (arriving over player:rolled) animates the player who actually rolled, not
  // whoever this tab happens to think is on turn.
  //
  // ===== THE CLIENT NO LONGER TELLS THE SERVER WHERE TO MOVE =====
  // This walk is now a purely VISUAL animation of a move the server has already
  // decided. The server computed the destination from its own authoritative roll
  // and the player's own recorded position, so we animate the same number of
  // steps and then simply ASK the server to apply the move. The `position` is no
  // longer sent at all — the server derives it — and the ack tells us where the
  // player actually ended up, which we adopt as truth in case our local
  // arithmetic drifted.
  const animateMovement = (steps: number, playerId?: number, broadcast = true) => {
    const player = playerId !== undefined
      ? playersRef.current.find((p) => p.id === playerId)
      : playersRef.current.find((p) => p.isCurrentPlayer);
    if (!player) return;

    // Only the local active player's movement owns local turn controls
    // (`isMoving`, `gamePhase`, `moveTimeoutRef`). Replaying a remote peer's
    // walk MUST NEVER overwrite local `gamePhase` (which previously turned the
    // next player's fresh turn into END TURN only with no Roll button).
    const isLocalActor = broadcast && (!socketRoomRef.current || player.id === myPlayerIdRef.current);
    const activeTimerRef = isLocalActor ? moveTimeoutRef : remoteMoveTimeoutRef;

    if (activeTimerRef.current !== null) {
      window.clearTimeout(activeTimerRef.current);
      activeTimerRef.current = null;
    }

    if (isLocalActor) {
      isMovingRef.current = true;
      setIsMoving(true);
      setGamePhase("MOVING...");
    }
    setPlayers((prev) => prev.map((p) => (p.id === player.id ? { ...p, mood: "flat" } : p)));

    let remaining = steps;
    let currentPos = player.position;
    let stepIndex = 0;

    const step = () => {
      if (remaining <= 0) {
        activeTimerRef.current = null;
        playSfx("land");
        if (isLocalActor) {
          isMovingRef.current = false;
          setIsMoving(false);
          setGamePhase("ACTION");
        }
        // Movement is complete: ASK the server to apply it. No position is sent
        // — the server derives the destination from the roll it issued. Mirrors
        // player:rolled's broadcast flag: false when replaying a remote player's
        // roll, so we don't echo their own move back at them or trigger local
        // card draws / purchase modals on peers' screens.
        const isOnline = Boolean(socketRef.current?.connected && socketRoomRef.current);
        if (broadcast && isOnline) {
          setPendingMoveAck(true);
          socketRef.current?.emit(
            "player:moved",
            { playerId: player.id, actionId: newActionId() },
            (res: { ok: boolean; position?: number; from?: number; money?: number; passedGo?: boolean; code?: string; error?: string; inJail?: boolean; jailTurns?: number; consecutiveDoubles?: number; hasExtraTurn?: boolean; pendingCardDraw?: boolean } | null) => {
              // Adopt the server's computed destination. The local walk is only
              // an animation; this is where the token actually is.
              if (res && res.ok && typeof res.position === "number") {
                if (typeof res.consecutiveDoubles === "number") setConsecutiveDoubles(res.consecutiveDoubles);
                if (typeof res.hasExtraTurn === "boolean") setHasExtraTurn(res.hasExtraTurn);
                setPlayers((prev) =>
                  prev.map((p) =>
                    p.id === player.id
                      ? {
                          ...p,
                          position: res.position as number,
                          ...(typeof res.money === "number" ? { money: res.money } : {}),
                          ...(typeof res.inJail === "boolean" ? { inJail: res.inJail, jailTurns: res.jailTurns ?? p.jailTurns } : {}),
                        }
                      : p
                  )
                );
                if (
                  shouldRunLocalLanding({
                    isOnline: true,
                    isBroadcast: true,
                    landingPlayerId: player.id,
                    myPlayerId: myPlayerIdRef.current,
                  })
                ) {
                  const landedTile = BOARD_TILES[res.position] ?? BOARD_TILES[currentPos];
                  const isCardLanding = Boolean(res.pendingCardDraw || landedTile?.type === "card");
                  if (isCardLanding) {
                    setPendingCardDraw(true);
                  } else {
                    setGamePhase(res.hasExtraTurn ? "ACTION" : "END TURN");
                  }
                  setPendingMoveAck(false);
                  if (landedTile) handleLanding(landedTile, player.id, true);
                } else {
                  setPendingMoveAck(false);
                }
              } else {
                setPendingMoveAck(false);
                if (res && res.ok === false) {
                  addLog(`⚠️ Move refused: ${res.error || res.code || "unknown reason"}`);
                }
              }
            }
          );
        } else if (
          shouldRunLocalLanding({
            isOnline,
            isBroadcast: broadcast,
            landingPlayerId: player.id,
            myPlayerId: myPlayerIdRef.current,
          })
        ) {
          handleLanding(BOARD_TILES[currentPos], player.id, broadcast);
        }
        return;
      }

      currentPos = (currentPos + 1) % BOARD_SIZE;
      remaining--;

      // NOTE: START bonuses are still rendered here for the animation, but the
      // authoritative balance comes from the server (it stamps `money` onto the
      // player:moved broadcast). The local `moneyDelta` accumulation was removed
      // because it was never sent anywhere — the server ignores a client `money`
      // field on player:moved by design.
      const landsOnStart = currentPos === 0 && remaining <= 0;

      if (currentPos === 0) {
        if (isLocalActor) setHasSkillCard(true);
        addLog(`${player.name} ${landsOnStart ? "landed on" : "passed"} START`);
      }

      setPlayers((prev) =>
        prev.map((p) => (p.id === player.id ? { ...p, position: currentPos } : p))
      );
      playSfx("step", { stepIndex: stepIndex++ });
      activeTimerRef.current = window.setTimeout(step, fastMode ? 130 : 260);
    };

    step();
  };

  const checkForWinnerAmong = (list: Player[]) => {
    const alive = list.filter((p) => !p.isBankrupt);
    if (alive.length === 1) setWinner(alive[0]);
    // Nobody left at all (the last player surrendered or left): the game is over
    // with no winner. We still surface a Game Over state so the board stops
    // pretending the game is live — there is no one to take a turn.
    else if (alive.length === 0) {
      addLog("🏳️ Game over — no players remain.");
    }
  };

  // A player who can't cover what they owe goes bankrupt: every property
  // they own transfers to whoever they owed (or back to the bank for tax),
  // any houses on those tiles are cleared, and they're marked out of the
  // game so endTurn skips them from here on.
  const declareBankruptcy = (playerId: number, creditorId?: number) => {
    const player = playersRef.current.find((p) => p.id === playerId);
    if (!player || player.isBankrupt) return;

    const ownedTileIds = Object.keys(propertyOwnership)
      .map(Number)
      .filter((tileId) => propertyOwnership[tileId] === playerId);

    setPropertyOwnership((prev) => {
      const next = { ...prev };
      ownedTileIds.forEach((tileId) => {
        if (creditorId) next[tileId] = creditorId;
        else delete next[tileId];
      });
      return next;
    });

    if (ownedTileIds.length) {
      setPropertyHouses((prev) => {
        const next = { ...prev };
        ownedTileIds.forEach((tileId) => {
          next[tileId] = 0;
        });
        return next;
      });
    }

    const wasCurrent = player.isCurrentPlayer;

    setPlayers((prev) => {
      let nextCurrentId: number | null = null;
      if (wasCurrent) {
        const currentIdx = prev.findIndex((p) => p.id === playerId);
        for (let i = 1; i <= prev.length; i++) {
          const candidate = prev[(currentIdx + i) % prev.length];
          if (!candidate.isBankrupt && candidate.id !== playerId) {
            nextCurrentId = candidate.id;
            break;
          }
        }
      }

      const updated = prev.map((p) => {
        if (p.id === playerId) {
          return { ...p, isBankrupt: true, money: 0, isCurrentPlayer: false };
        }
        if (nextCurrentId !== null && p.id === nextCurrentId) {
          return { ...p, isCurrentPlayer: true };
        }
        return p;
      });
      checkForWinnerAmong(updated);
      return updated;
    });

    // Clean up vote kick states for/by this player
    setKickVotes((prev) => {
      const next: Record<number, number[]> = {};
      for (const [key, voters] of Object.entries(prev)) {
        const tId = Number(key);
        if (tId === playerId) continue;
        const filtered = voters.filter((id) => id !== playerId);
        if (filtered.length > 0) next[tId] = filtered;
      }
      return next;
    });

    setSelectedPlayerId((prev) => (prev === playerId ? null : prev));
    setActiveModal(null);

    const creditor = creditorId ? playersRef.current.find((p) => p.id === creditorId) : undefined;
    addLog(
      `${player.name} went BANKRUPT${creditor ? ` — ${creditor.name} seized their properties` : " — properties returned to the bank"
      }.`
    );

    if (wasCurrent) {
      setGamePhase("YOUR TURN");
      setIsMoving(false);
      setIsRolling(false);
    }
  };

  const handleVoluntaryBankruptcy = (playerId: number) => {
    const player = playersRef.current.find((p) => p.id === playerId);
    if (!player || player.isBankrupt) return;

    addLog(`🏳️ ${player.name} surrendered and declared bankruptcy.`);
    socketRef.current?.emit("player:bankrupt", { playerId, actionId: newActionId() });
    setShowBankruptModal(false);
    declareBankruptcy(playerId);
  };

  const togglePlayerKickVote = (targetId: number, voterId?: number) => {
    if (winner) return;
    const target = playersRef.current.find((p) => p.id === targetId && !p.isBankrupt);
    if (!target) return;

    if (socketRef.current?.connected) {
      socketRef.current.emit("player:kick-vote", { targetId, actionId: newActionId() });
      return;
    }

    const voter = playersRef.current.find((p) => p.id === (voterId ?? currentPlayer?.id) && !p.isBankrupt);
    if (!voter || targetId === voter.id) return;

    const otherAlive = playersRef.current.filter((p) => !p.isBankrupt && p.id !== targetId);
    const totalOthers = otherAlive.length;
    if (totalOthers <= 0) return;

    setKickVotes((prev) => {
      const currentVoters = prev[targetId] || [];
      const alreadyVoted = currentVoters.includes(voter.id);

      let nextVoters: number[];
      if (alreadyVoted) {
        nextVoters = currentVoters.filter((id) => id !== voter.id);
        addLog(`🗳️ ${voter.name} withdrew vote to kick ${target.name} (${nextVoters.length}/${totalOthers})`);
      } else {
        // Enforce: one player can only vote other player once!
        nextVoters = [...currentVoters, voter.id];
        addLog(`🗳️ ${voter.name} voted to kick ${target.name} (${nextVoters.length}/${totalOthers})`);
      }

      if (nextVoters.length >= totalOthers) {
        setTimeout(() => {
          addLog(`🚨 ${target.name} received votes from all other players and was VOTE-KICKED out!`);
          setKickVotes((kPrev) => {
            const copy = { ...kPrev };
            delete copy[targetId];
            return copy;
          });
          declareBankruptcy(targetId);
        }, 150);
      }

      return { ...prev, [targetId]: nextVoters };
    });
  };

  // Moves a player to a target tile (for card-driven jumps rather than a dice
  // roll), then resolves whatever they land on exactly like a normal move.
  //
  // ===== THIS IS A VISUAL JUMP ONLY =====
  // The server derives every position from its own roll state, so a card jump
  // cannot be pushed at it as a position. We animate the jump locally and DO NOT
  // emit player:moved — the server never learned about this jump, so telling it
  // "I am on tile 39 now" is exactly the teleport we removed. Card jumps are
  // therefore local presentation; the authoritative board advances only through
  // a server-issued roll plus a player:moved request.
  const teleportAndLand = (playerId: number, targetIndex: number, broadcast = true) => {
    const player = playersRef.current.find((p) => p.id === playerId);
    if (!player) return;

    setPlayers((prev) =>
      prev.map((p) => (p.id === playerId ? { ...p, position: targetIndex } : p))
    );
    addLog(`${player.name} advanced to ${BOARD_TILES[targetIndex]?.name || `tile ${targetIndex}`}.`);

    moveTimeoutRef.current = window.setTimeout(() => handleLanding(BOARD_TILES[targetIndex], playerId, broadcast), 300);
  };

  const applyServerCardOutcome = (data: CardDrawnEvent, source: "card:details" | "card:drawn" = "card:drawn") => {
    if (data.actionId) {
      const dedupeKey = `${source}:${data.actionId}`;
      if (processedCardActionsRef.current.has(dedupeKey)) {
        return;
      }
      processedCardActionsRef.current.add(dedupeKey);
      if (processedCardActionsRef.current.size > 128) {
        const oldest = processedCardActionsRef.current.values().next().value;
        if (oldest) processedCardActionsRef.current.delete(oldest);
      }
    }

    const player = playersRef.current.find((p) => p.id === data.playerId);
    const pName = player?.name || `Player ${data.playerId}`;
    const swapTarget = data.swap
      ? playersRef.current.find((p) => p.id === data.swap?.targetId)
      : undefined;
    const destTile = BOARD_TILES[data.position];
    const owner =
      data.landingEffect?.ownerId !== undefined
        ? playersRef.current.find((p) => p.id === data.landingEffect?.ownerId)
        : undefined;

    const resolution = resolveCardEventForClient(data, {
      source,
      myPlayerId: myPlayerIdRef.current,
      playerName: pName,
      swapTargetName: swapTarget?.name ?? data.swap?.targetName ?? null,
      destTileName: destTile?.name ?? null,
      ownerName: owner?.name ?? null,
    });

    for (const msg of resolution.logMessages) {
      addLog(msg);
    }

    if (resolution.grantSkillCardToMe) {
      setHasSkillCard(true);
    }

    if (typeof data.consecutiveDoubles === "number") setConsecutiveDoubles(data.consecutiveDoubles);
    if (typeof data.hasExtraTurn === "boolean") setHasExtraTurn(data.hasExtraTurn);

    setPlayers((prev) =>
      prev.map((p) => {
        if (p.id === data.playerId) {
          const isJail = typeof data.inJail === "boolean" ? data.inJail : data.card?.movementType === "jail";
          if (isJail) {
            setHasExtraTurn(false);
            setConsecutiveDoubles(0);
          }
          const jailTurns = typeof data.jailTurns === "number" ? data.jailTurns : 0;
          const jailCards = typeof data.jailCards === "number"
            ? data.jailCards
            : (data.grantJailCard ? (p.jailCards ?? 0) + 1 : (p.jailCards ?? 0));
          return {
            ...p,
            position: data.position,
            money: data.money,
            jailCards,
            mood: (data.card?.money && data.card.money < 0) ? "flat" : "happy",
            ...(isJail ? { inJail: true, jailTurns } : {}),
          };
        }
        if (data.swap && p.id === data.swap.targetId) {
          return { ...p, position: data.swap.targetPosition };
        }
        return p;
      })
    );

    // Private card details and buy/auction prompts ONLY ever open for the
    // drawing player receiving the server's targeted `card:details` event.
    // Peers receiving `card:drawn` NEVER mutate privateCardModal or activeModal.
    if (resolution.isPrivateForMe) {
      setPendingCardDraw(false);
      const isJail = typeof data.inJail === "boolean" ? data.inJail : data.card?.movementType === "jail";
      if (isJail) {
        setHasExtraTurn(false);
        setConsecutiveDoubles(0);
        setGamePhase("END TURN");
      }
      setPrivateCardModal(resolution.privateCardBanner);
      setShowPrivateCardPopup(resolution.shouldShowCardPopup);
      if (resolution.shouldOpenPropertyModal && resolution.propertyModalTileId !== null) {
        const tileToOpen = BOARD_TILES[resolution.propertyModalTileId];
        if (tileToOpen) {
          setActiveModal(tileToOpen);
        }
      }
    }
  };

  applyServerCardOutcomeRef.current = applyServerCardOutcome;

  // Rolls and applies a Treasure/Surprise outcome. The odds and effects
  // match exactly what the rules modal for these tiles already promises.
  // In networked play, the SERVER authoritatively determines the card,
  // computes rewards/penalties, validates and executes movement, and broadcasts the state.
  const resolveCard = (kind: "treasure" | "surprise", playerId: number, broadcast = true) => {
    const player = playersRef.current.find((p) => p.id === playerId);
    if (!player) return;

    const isOnline = Boolean(socketRef.current?.connected && socketRoomRef.current);
    if (isOnline) {
      // NEVER run the offline/local card engine for a peer's replayed roll in
      // networked multiplayer — peers receive public updates via `card:drawn`.
      if (!broadcast || playerId !== myPlayerIdRef.current) {
        return;
      }
      setPendingCardDraw(true);
      const actionId = newActionId();
      socketRef.current?.emit(
        "card:draw",
        { playerId, actionId },
        (res: CardDrawnEvent | null) => {
          if (res && res.ok) {
            applyServerCardOutcome(res, "card:details");
          } else {
            setPendingCardDraw(false);
            if (res && res.ok === false) {
              addLog(`⚠️ Card draw refused: ${res.error || res.code || "unknown reason"}`);
            }
          }
        }
      );
      return;
    }

    const roll = rollD6();

    if (kind === "treasure") {
      if (roll <= 2) {
        setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, money: p.money + 100, mood: "happy" } : p)));
        addLog(`${player.name} drew Treasure (${roll}): +$100 from the bank.`);
      } else if (roll <= 4) {
        setHasSkillCard(true);
        setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, money: p.money + 200, mood: "happy" } : p)));
        addLog(`${player.name} drew Treasure (${roll}): +$200 and a free Movement Card.`);
      } else if (roll === 5) {
        const targetIdx = findNearestTileIndex(player.position, "airport");
        addLog(`${player.name} drew Treasure (${roll}): advances to the nearest Airport.`);
        teleportAndLand(playerId, targetIdx, broadcast);
      } else {
        const amount = 150;
        if (player.money < amount) {
          declareBankruptcy(playerId);
        } else {
          setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, money: p.money - amount, mood: "flat" } : p)));
          collectToRestHouse(amount);
          addLog(`${player.name} drew Treasure (${roll}): pays -$150 luxury tax.`);
        }
      }
      return;
    }

    if (roll <= 2) {
      setPlayers((prev) =>
        prev.map((p) => (p.id === playerId ? { ...p, position: 10, inJail: true, jailTurns: 0, mood: "flat" } : p))
      );
      // KNOWN GAP: the server has no jail field, so the position syncs to tile 10
      // but the jail state does NOT reach remote clients (and the server does not
      // enforce it). Fixing this needs a follow-up event or a server-side jail
      // model — out of scope here.
      addLog(`${player.name} drew Surprise (${roll}): sent straight to JAIL.`);
    } else if (roll <= 4) {
      const targetIdx = (player.position + 8) % BOARD_SIZE;
      addLog(`${player.name} drew Surprise (${roll}): jumps forward 8 spaces.`);
      teleportAndLand(playerId, targetIdx, broadcast);
    } else if (roll === 5) {
      setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, money: p.money + 250, mood: "happy" } : p)));
      addLog(`${player.name} drew Surprise (${roll}): receives a $250 dividend.`);
    } else {
      const others = playersRef.current.filter((p) => p.id !== playerId && !p.isBankrupt);
      if (others.length === 0) {
        addLog(`${player.name} drew Surprise (${roll}): no one else to swap with.`);
        return;
      }
      const target = pickRandom(others);
      setPlayers((prev) =>
        prev.map((p) => {
          if (p.id === playerId) return { ...p, position: target.position };
          if (p.id === target.id) return { ...p, position: player.position };
          return p;
        })
      );
      // Two-sided swap: player:moved's turnGate would reject the emit for the
      // non-acting partner, so the server-authoritative players:swapped event
      // performs and broadcasts both position changes instead.
      if (broadcast) {
        socketRef.current?.emit("players:swapped", { playerId, targetId: target.id, actionId: newActionId() });
      }
      addLog(`${player.name} drew Surprise (${roll}): swapped places with ${target.name}.`);
    }
  };

  const handleLanding = (tile: Tile, playerId: number, broadcast = true) => {
    const player = playersRef.current.find((p) => p.id === playerId);
    if (!player) return;

    if (tile.id === 20) {
      if (broadcast && socketRef.current?.connected) {
        socketRef.current.emit(
          "rest-house:resolve",
          { playerId, actionId: newActionId() },
          (res: { ok: boolean; fee?: number; payout?: number; pot?: number; money?: number; isResting?: boolean; error?: string } | null) => {
            if (res && res.ok) {
              if (typeof res.pot === "number") setRestHousePot(res.pot);
              if (typeof res.money === "number") {
                setPlayers((prev) =>
                  prev.map((p) =>
                    p.id === playerId ? { ...p, money: res.money!, mood: "happy", isResting: true } : p
                  )
                );
              }
              if ((res.payout || 0) > 0) {
                addLog(`${player.name} landed on REST HOUSE and collected +$${res.payout}.`);
              } else {
                addLog(`${player.name} landed on REST HOUSE and rests for one turn.`);
              }
            }
          }
        );
        return;
      }
      if (!broadcast) return;

      // "rest" mode: no money system at rest house — just skip one turn.
      if (restHouseMode === "rest" || !enableRestHousePot) {
        addLog(`${player.name} landed on REST HOUSE and rests for one turn (no money).`);
        setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, isResting: true } : p)));
        return;
      }
      const potPayout = restHousePot;
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === playerId ? { ...p, money: p.money + potPayout, mood: "happy", isResting: true } : p
        )
      );
      setRestHousePot(0);
      if (potPayout > 0) {
        addLog(`${player.name} landed on REST HOUSE and collected +$${potPayout}.`);
      } else {
        addLog(`${player.name} landed on REST HOUSE and rests for one turn.`);
        setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, isResting: true } : p)));
      }
      return;
    }

    if (tile.id === 30) {
      if (broadcast && socketRef.current?.connected) {
        socketRef.current.emit(
          "club:pay",
          { playerId, actionId: newActionId() },
          (res: { ok: boolean; fee?: number; paid?: number; cardCount?: number; houseCount?: number; pot?: number; money?: number; isBankrupt?: boolean; error?: string } | null) => {
            if (res && res.ok) {
              if (typeof res.pot === "number") setRestHousePot(res.pot);
              if (typeof res.money === "number") {
                setPlayers((prev) =>
                  prev.map((p) =>
                    p.id === playerId ? { ...p, money: res.money!, mood: "flat", isBankrupt: res.isBankrupt ?? p.isBankrupt } : p
                  )
                );
              }
              if (res.isBankrupt) {
                declareBankruptcy(playerId);
              } else if ((res.fee || 0) <= 0) {
                addLog(`${player.name} visited CLUB — no fee.`);
              } else {
                addLog(`${player.name} paid -$${res.paid ?? res.fee} at CLUB (${res.cardCount ?? 0} card + ${res.houseCount ?? 0} houses).`);
              }
            }
          }
        );
        return;
      }
      if (!broadcast) return;

      const cardCount = hasSkillCard ? 1 : 0;
      const houseCount = getPlayerHouseCount(playerId);
      const clubFee = cardCount * 50 + houseCount * 100;

      if (clubFee <= 0) {
        addLog(`${player.name} visited CLUB — no fee.`);
        return;
      }

      if (player.money < clubFee) {
        declareBankruptcy(playerId);
        return;
      }

      setPlayers((prev) =>
        prev.map((p) =>
          p.id === playerId ? { ...p, money: Math.max(0, p.money - clubFee), mood: "flat" } : p
        )
      );
      collectToRestHouse(clubFee);
      addLog(`${player.name} paid -$${clubFee} at CLUB (${cardCount} card + ${houseCount} houses).`);
      return;
    }

    if (tile.type === "tax") {
      if (broadcast && socketRef.current?.connected) {
        socketRef.current.emit(
          "tax:pay",
          { playerId, tileId: tile.id, actionId: newActionId() },
          (res: { ok: boolean; amount?: number; paid?: number; pot?: number; money?: number; isBankrupt?: boolean; error?: string } | null) => {
            if (res && res.ok) {
              if (typeof res.pot === "number") setRestHousePot(res.pot);
              if (typeof res.money === "number") {
                setPlayers((prev) =>
                  prev.map((p) =>
                    p.id === playerId ? { ...p, money: res.money!, mood: "flat", isBankrupt: res.isBankrupt ?? p.isBankrupt } : p
                  )
                );
              }
              if (res.isBankrupt) {
                declareBankruptcy(playerId);
              } else {
                addLog(`${player.name} paid -$${res.paid ?? res.amount} tax.`);
              }
            }
          }
        );
        return;
      }
      if (!broadcast) return;

      // Offline fallback
      const amount = Math.abs(parsePrice(tile.price) || 0);
      if (player.money < amount) {
        declareBankruptcy(playerId);
        return;
      }
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === playerId ? { ...p, money: Math.max(0, p.money - amount), mood: "flat" } : p
        )
      );
      collectToRestHouse(amount);
      addLog(`${player.name} paid -$${amount} tax.`);
      return;
    }

    if (PROPERTY_TYPES.has(tile.type) || UTILITY_TYPES.has(tile.type)) {
      const ownerId = propertyOwnership[tile.id];
      if (ownerId && ownerId !== playerId) {
        const owner = playersRef.current.find((p) => p.id === ownerId);
        // If owner is in jail and jail doesn't collect rent, no rent is paid
        if (owner?.inJail && !jailCollectsRent) {
          setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, mood: "happy" } : p)));
          addLog(`${player.name} landed on ${tile.name} (owned by ${owner?.name}) but they're in JAIL and don't collect rent.`);
          return;
        }

        // Mortgaged property collects no rent
        if (propertyMortgaged[tile.id]) {
          setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, mood: "happy" } : p)));
          addLog(`${player.name} landed on ${tile.name} (owned by ${owner?.name}) but it is MORTGAGED and collects no rent.`);
          return;
        }

        const houses = propertyHouses[tile.id] || 0;
        const isFullMonopoly =
          PROPERTY_TYPES.has(tile.type) &&
          houses === 0 &&
          BOARD_TILES.filter((t) => t.type === tile.type).every((t) => propertyOwnership[t.id] === ownerId);
        const baseRent = PROPERTY_TYPES.has(tile.type)
          ? calculateRent(tile, houses)
          : calculateUtilityRent(tile, ownerId);
        const rent = isFullMonopoly ? baseRent * 2 : baseRent;

        if (broadcast && socketRef.current?.connected) {
          socketRef.current.emit(
            "rent:paid",
            {
              payerId: playerId,
              ownerId,
              tileId: tile.id,
              allowLiquidation: player.money < rent && enableMortgage,
              actionId: newActionId(),
            },
            (res: { ok: boolean; code?: string; owed?: number; shortfall?: number; isBankrupt?: boolean; paid?: number; amount?: number; payerMoney?: number; ownerMoney?: number; propertyOwnership?: Record<number, number>; error?: string } | null) => {
              if (res && res.ok === false && res.code === "INSUFFICIENT_FUNDS_LIQUIDATE") {
                setPendingRentDebt({
                  ownerId,
                  ownerName: owner?.name || `Player ${ownerId}`,
                  tileId: tile.id,
                  tileName: tile.name,
                  owed: res.owed ?? rent,
                });
                addLog(
                  `⚠️ You owe $${res.owed ?? rent} rent to ${owner?.name} (short by $${res.shortfall ?? Math.max(0, rent - player.money)}). Sell houses or mortgage properties to raise cash!`
                );
                return;
              }
              setPendingRentDebt(null);
              if (res && res.ok && res.isBankrupt) {
                declareBankruptcy(playerId, ownerId);
              }
            }
          );
          if (player.money >= rent) {
            setPlayers((prev) =>
              prev.map((p) => {
                if (p.id === playerId) return { ...p, money: Math.max(0, p.money - rent), mood: "flat" };
                if (p.id === ownerId) return { ...p, money: p.money + rent };
                return p;
              })
            );
            addLog(`${player.name} paid -$${rent} rent to ${owner?.name} (+$${rent}) on ${tile.name}.`);
          }
          return;
        }
        if (!broadcast && socketRef.current?.connected && socketRoomRef.current) {
          return;
        }

        if (player.money < rent) {
          declareBankruptcy(playerId, ownerId);
          return;
        }

        setPlayers((prev) =>
          prev.map((p) => {
            if (p.id === playerId) return { ...p, money: Math.max(0, p.money - rent), mood: "flat" };
            if (p.id === ownerId) return { ...p, money: p.money + rent };
            return p;
          })
        );
        addLog(`${player.name} paid -$${rent} rent to ${owner?.name} (+$${rent}) on ${tile.name}.`);
      } else {
        setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, mood: "happy" } : p)));
        const isOnline = Boolean(socketRef.current?.connected && socketRoomRef.current);
        if (
          !ownerId &&
          shouldRunLocalLanding({
            isOnline,
            isBroadcast: broadcast,
            landingPlayerId: playerId,
            myPlayerId: myPlayerIdRef.current,
          })
        ) {
          setActiveModal(tile);
        }
      }
      return;
    }

    if (tile.type === "go_to_jail" || tile.name?.toLowerCase() === "go to jail") {
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === playerId ? { ...p, position: 10, inJail: true, jailTurns: 0, mood: "flat" } : p
        )
      );
      addLog(`🚨 ${player.name} landed on GO TO JAIL! Sent straight to JAIL.`);
      setHasExtraTurn(false);
      setConsecutiveDoubles(0);
      setGamePhase("END TURN");
      return;
    }

    if (tile.type === "card") {
      resolveCard(tile.name === "TREASURE" ? "treasure" : "surprise", playerId, broadcast);
      return;
    }

    if (tile.id === 10) {
      addLog(`${player.name} is Just Visiting JAIL.`);
      setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, mood: "happy" } : p)));
      return;
    }

    setPlayers((prev) => prev.map((p) => (p.id === playerId ? { ...p, mood: "happy" } : p)));
  };

  const rollDice = () => {
    if (!isMyTurn || isRolling || isRollingRef.current || isMoving || winner) return;
    if (activeModal || (showPrivateCardPopup && privateCardModal) || pendingCardDraw || pendingMoveAck || activeAuction) return;
    if (roomId && hasRolledThisTurn && !hasExtraTurn) return;
    if (!roomId && gamePhase !== "YOUR TURN" && !(gamePhase === "ACTION" && hasExtraTurn)) return;
    if (currentPlayer?.isResting && restHouseMode === "rest") {
      addLog(`${currentPlayer.name} is resting and cannot play this turn.`);
      return;
    }

    // A game needs at least 2 players, and in multiplayer only the host may
    // open the game. The server confirms and broadcasts `game:started` to all.
    if (!isGameStarted) {
      if (roomId && roomRole !== "host") {
        addLog("⚠️ Waiting for the host to start the game.");
        return;
      }
      const seated = playersRef.current.filter((p) => (roomId ? p.hasSeat : (p.hasSeat || p.name.trim()))).length;
      if (seated < 2) {
        addLog("⚠️ Need at least 2 players to start.");
        return;
      }
      if (!roomId) {
        setPlayers((prev) => normalizePlayerNames(prev));
        isGameStartedRef.current = true;
        setIsGameStarted(true);
        setTurnDeadline(null);
        addLog(`🎲 Game started! Settings are now locked.`);
      }
    }

    // ===== THE SERVER ROLLS THE DICE =====
    // We do NOT generate dice locally any more. We ask the server to roll, and
    // it answers with the authoritative result. The animation is started from
    // that answer, so the number shown on screen is always the number the server
    // will move the player by — a client cannot "roll" a 12 any more than it can
    // move itself. The optimistic local roll that used to sit here was the hole
    // this closes.
    const roller = myPlayer;
    if (!roller || roller.id !== currentPlayer?.id) return;

    isRollingRef.current = true;
    setIsRolling(true);
    setGamePhase("ROLLING...");
    pendingRollPlayerIdRef.current = roller.id;
    pendingRollRemoteRef.current = false;

    socketRef.current?.emit(
      "player:rolled",
      { playerId: roller.id },
      (res: { ok: boolean; dice?: [number, number]; total?: number; isDoubles?: boolean; consecutiveDoubles?: number; hasExtraTurn?: boolean; speeding?: boolean; inJail?: boolean; jailTurns?: number; code?: string; error?: string } | null) => {
        if (!res || !res.ok || !Array.isArray(res.dice)) {
          // The server refused the roll (not our turn, already rolled, etc.).
          // Unwind the optimistic UI so the player is not stuck in "Rolling...".
          isRollingRef.current = false;
          setIsRolling(false);
          pendingRollPlayerIdRef.current = null;

          if (res?.code === "NO_EXTRA_ROLL") {
            // Player already rolled and moved this turn with no extra roll:
            // show END TURN immediately rather than trapping on Roll.
            setHasRolledThisTurn(true);
            setHasExtraTurn(false);
            setGamePhase("END TURN");
            return;
          }

          if (res?.code === "ROLL_ALREADY_PENDING") {
            // Recover from a previously unconsumed server roll by applying player:moved
            // so the player lands cleanly and reaches END TURN (or extra roll on doubles).
            setHasRolledThisTurn(true);
            setPendingMoveAck(true);
            socketRef.current?.emit(
              "player:moved",
              { playerId: roller.id, actionId: newActionId() },
              (mvRes: { ok: boolean; position?: number; money?: number; inJail?: boolean; jailTurns?: number; consecutiveDoubles?: number; hasExtraTurn?: boolean; pendingCardDraw?: boolean; code?: string } | null) => {
                if (mvRes && mvRes.ok && typeof mvRes.position === "number") {
                  if (typeof mvRes.consecutiveDoubles === "number") setConsecutiveDoubles(mvRes.consecutiveDoubles);
                  if (typeof mvRes.hasExtraTurn === "boolean") setHasExtraTurn(mvRes.hasExtraTurn);
                  setPlayers((prev) =>
                    prev.map((p) =>
                      p.id === roller.id
                        ? {
                            ...p,
                            position: mvRes.position as number,
                            ...(typeof mvRes.money === "number" ? { money: mvRes.money } : {}),
                            ...(typeof mvRes.inJail === "boolean" ? { inJail: mvRes.inJail, jailTurns: mvRes.jailTurns ?? p.jailTurns } : {}),
                          }
                        : p
                    )
                  );
                  const landedTile = BOARD_TILES[mvRes.position];
                  const isCardLanding = Boolean(mvRes.pendingCardDraw || landedTile?.type === "card");
                  if (isCardLanding) {
                    setPendingCardDraw(true);
                    setGamePhase("ACTION");
                  } else {
                    setGamePhase(mvRes.hasExtraTurn ? "ACTION" : "END TURN");
                  }
                  setPendingMoveAck(false);
                  if (landedTile) handleLanding(landedTile, roller.id, true);
                } else {
                  setPendingMoveAck(false);
                  // If failed jail roll blocked movement (IN_JAIL), show END TURN
                  if (mvRes?.code === "IN_JAIL") {
                    setHasExtraTurn(false);
                    setGamePhase("END TURN");
                  } else {
                    setGamePhase("END TURN");
                  }
                }
              }
            );
            return;
          }

          setGamePhase("YOUR TURN");
          addLog(`⚠️ Roll refused: ${res?.error || res?.code || "no response"}`);
          return;
        }
        setHasRolledThisTurn(true);
        if (typeof res.consecutiveDoubles === "number") setConsecutiveDoubles(res.consecutiveDoubles);
        if (typeof res.hasExtraTurn === "boolean") setHasExtraTurn(res.hasExtraTurn);

        if (res.speeding) {
          addLog(`🚨 ${roller.name} rolled 3 consecutive doubles! Sent straight to JAIL for speeding.`);
          setPlayers((prev) =>
            prev.map((p) =>
              p.id === roller.id ? { ...p, position: 10, inJail: true, jailTurns: 0, mood: "flat" } : p
            )
          );
          isRollingRef.current = false;
          setIsRolling(false);
          setIsMoving(false);
          setHasExtraTurn(false);
          setConsecutiveDoubles(0);
          setGamePhase("END TURN");
          return;
        }

        // Animate the SERVER's dice.
        setDice([res.dice[0], res.dice[1]]);
        setRollTrigger((value) => value + 1);
        playSfx("diceRoll");
      }
    );
  };

  // Applies a settled roll for a given player: jail handling, the walk across the
  // board, then the landing effect. Extracted from handleDiceSettled so a REMOTE
  // roll arriving over player:rolled replays exactly the same logic for the player
  // who actually rolled.
  //
  // NOTE: this no longer emits player:rolled. The roll already happened on the
  // server (rollDice asked for it and got the dice back in the ack); re-emitting
  // it here would request a SECOND roll and invalidate the one being animated.
  // `broadcast` now only controls whether the resulting player:moved request is
  // sent, which is what distinguishes the local player's own move from the
  // animation of a peer's.
  const applyRollResult = (playerId: number, first: number, second: number, broadcast: boolean) => {
    const total = first + second;
    const isDoubles = first === second;
    const player = playersRef.current.find((p) => p.id === playerId);
    if (!player) return;

    if (player.inJail) {
      if (isDoubles) {
        addLog(`Rolled ${total} (${first} + ${second}) — doubles! ${player.name} breaks out of JAIL.`);
        setPlayers((prev) => prev.map((p) => (p.id === player.id ? { ...p, inJail: false, jailTurns: 0 } : p)));
        triggerJailBreak(player.id);
        setHasExtraTurn(false);
        animateMovement(total, player.id, broadcast);
      } else {
        const nextJailTurns = (player.jailTurns || 0) + 1;
        if (nextJailTurns >= 3) {
          const bail = 100;
          addLog(`Rolled ${total} (${first} + ${second}) — no doubles. ${player.name} is forced to pay -$${bail} bail and is released.`);
          setPlayers((prev) =>
            prev.map((p) =>
              p.id === player.id ? { ...p, inJail: false, jailTurns: 0, money: Math.max(0, p.money - bail) } : p
            )
          );
          collectToRestHouse(bail);
          triggerJailBreak(player.id);
        } else {
          addLog(`Rolled ${total} (${first} + ${second}) — no doubles. ${player.name} stays in JAIL (${nextJailTurns}/3).`);
          setPlayers((prev) => prev.map((p) => (p.id === player.id ? { ...p, jailTurns: nextJailTurns } : p)));
        }
        if (broadcast) {
          setGamePhase("END TURN");
        }
      }
      return;
    }

    if (isDoubles) {
      addLog(`Rolled ${total} (${first} + ${second}) — doubles!`);
    } else {
      addLog(`Rolled ${total} (${first} + ${second})`);
    }
    animateMovement(total, player.id, broadcast);
  };

  const handleDiceSettled = () => {
    if (!isRollingRef.current) return;
    isRollingRef.current = false;
    playSfx("diceLand");

    const [first, second] = dice;
    const playerId = pendingRollPlayerIdRef.current ?? playersRef.current.find((p) => p.isCurrentPlayer)?.id;
    const isRemote = pendingRollRemoteRef.current;
    pendingRollPlayerIdRef.current = null;
    pendingRollRemoteRef.current = false;
    setIsRolling(false);

    if (playerId === undefined) return;
    // Only a LOCALLY-initiated roll is broadcast; a remote roll was already sent
    // by its owner (and never loops back here — see the listener's guard).
    applyRollResult(playerId, first, second, !isRemote);
  };

  const payBail = () => {
    if (!isMyTurn || !currentPlayer || currentPlayer.isResting || !currentPlayer.inJail || gamePhase !== "YOUR TURN" || winner) return;
    const bail = 100;
    if (currentPlayer.money < bail) {
      addLog(`${currentPlayer.name} can't afford the $${bail} bail.`);
      return;
    }

    if (socketRef.current?.connected) {
      socketRef.current.emit(
        "jail:pay-bail",
        { playerId: currentPlayer.id, actionId: newActionId() },
        (res: { ok: boolean; bail?: number; money?: number; inJail?: boolean; jailTurns?: number; code?: string; error?: string } | null) => {
          if (res && res.ok) {
            setPlayers((prev) =>
              prev.map((p) =>
                p.id === currentPlayer.id
                  ? { ...p, inJail: false, jailTurns: 0, money: typeof res.money === "number" ? res.money : p.money - bail }
                  : p
              )
            );
            collectToRestHouse(res.bail || bail);
            triggerJailBreak(currentPlayer.id);
            addLog(`${currentPlayer.name} paid -$${res.bail || bail} bail and was released from JAIL.`);
          } else if (res && res.ok === false) {
            addLog(`⚠️ Bail refused: ${res.error || res.code || "unknown reason"}`);
          }
        }
      );
      return;
    }

    setPlayers((prev) =>
      prev.map((p) => (p.id === currentPlayer.id ? { ...p, inJail: false, jailTurns: 0, money: p.money - bail } : p))
    );
    collectToRestHouse(bail);
    triggerJailBreak(currentPlayer.id);
    addLog(`${currentPlayer.name} paid -$${bail} bail and is released from JAIL.`);
  };

  const useJailCard = () => {
    if (!isMyTurn || !currentPlayer || currentPlayer.isResting || !currentPlayer.inJail || gamePhase !== "YOUR TURN" || winner) return;
    if ((currentPlayer.jailCards ?? 0) <= 0) {
      addLog(`⚠️ You do not have a Get Out of Jail Free card.`);
      return;
    }

    if (socketRef.current?.connected) {
      socketRef.current.emit(
        "jail:use-card",
        { playerId: currentPlayer.id, actionId: newActionId() },
        (res: { ok: boolean; inJail?: boolean; jailTurns?: number; jailCards?: number; code?: string; error?: string } | null) => {
          if (res && res.ok) {
            setPlayers((prev) =>
              prev.map((p) =>
                p.id === currentPlayer.id
                  ? { ...p, inJail: false, jailTurns: 0, jailCards: typeof res.jailCards === "number" ? res.jailCards : Math.max(0, (p.jailCards ?? 1) - 1) }
                  : p
              )
            );
            triggerJailBreak(currentPlayer.id);
            addLog(`🔓 ${currentPlayer.name} used a Get Out of Jail Free card and was released from JAIL.`);
          } else if (res && res.ok === false) {
            addLog(`⚠️ Card use refused: ${res.error || res.code || "unknown reason"}`);
          }
        }
      );
      return;
    }

    setPlayers((prev) =>
      prev.map((p) => (p.id === currentPlayer.id ? { ...p, inJail: false, jailTurns: 0, jailCards: Math.max(0, (p.jailCards ?? 1) - 1) } : p))
    );
    triggerJailBreak(currentPlayer.id);
    addLog(`🔓 ${currentPlayer.name} used a Get Out of Jail Free card and is released from JAIL.`);
  };

  const openSkillCard = () => {
    if (!isMyTurn || !enableMovementCards || !hasSkillCard || isRolling || isMoving || gamePhase !== "YOUR TURN" || winner || currentPlayer?.inJail || currentPlayer?.isResting) return;
    setShowCardSelector(true);
    setSelectedCardValue(null);
  };

  const confirmSkillCard = () => {
    if (!isMyTurn || !selectedCardValue || !hasSkillCard) return;
    if (!isGameStarted) {
      if (roomId && roomRole !== "host") {
        addLog("⚠️ Waiting for the host to start the game.");
        setShowCardSelector(false);
        return;
      }
      // Same rule as the explicit Start button and the roll path: the card use
      // would open the game, so a lone player must not be able to start it.
      const seated = playersRef.current.filter((p) => (roomId ? p.hasSeat : (p.hasSeat || p.name.trim()))).length;
      if (seated < 2) {
        addLog("⚠️ Need at least 2 players to start.");
        setShowCardSelector(false);
        return;
      }
      if (!roomId) {
        setPlayers((prev) => normalizePlayerNames(prev));
        isGameStartedRef.current = true;
        setIsGameStarted(true);
        addLog(`🃏 Game started! Settings are now locked.`);
      }
    }
    setHasSkillCard(false);
    setShowCardSelector(false);
    setConsecutiveDoubles(0);
    setHasExtraTurn(false);
    setHasRolledThisTurn(false);
    if (moveTimeoutRef.current !== null) {
      window.clearTimeout(moveTimeoutRef.current);
      moveTimeoutRef.current = null;
    }
    if (remoteMoveTimeoutRef.current !== null) {
      window.clearTimeout(remoteMoveTimeoutRef.current);
      remoteMoveTimeoutRef.current = null;
    }
    addLog(`Used Movement Card → ${selectedCardValue} spaces`);
    // The server records the card as the authoritative roll for this player; the
    // move itself is then derived server-side by player:moved (see
    // animateMovement), exactly like a dice roll.
    socketRef.current?.emit("player:skill-card", { movement: selectedCardValue });
    animateMovement(selectedCardValue);
  };

  const handlePayPendingRent = (forceBankrupt = false) => {
    if (!pendingRentDebt || !currentPlayer) return;
    const { ownerId, ownerName, tileId, tileName, owed } = pendingRentDebt;
    if (socketRef.current?.connected && roomId) {
      socketRef.current.emit(
        "rent:paid",
        {
          payerId: currentPlayer.id,
          ownerId,
          tileId,
          allowLiquidation: !forceBankrupt,
          actionId: newActionId(),
        },
        (res: { ok: boolean; code?: string; owed?: number; shortfall?: number; isBankrupt?: boolean; payerMoney?: number; ownerMoney?: number; error?: string } | null) => {
          if (res && res.ok === false && res.code === "INSUFFICIENT_FUNDS_LIQUIDATE") {
            addLog(`⚠️ Still short by $${res.shortfall ?? 0} for $${res.owed ?? owed} rent. Sell/mortgage more assets or declare bankruptcy.`);
            return;
          }
          if (res && res.ok) {
            setPendingRentDebt(null);
            if (res.isBankrupt) {
              declareBankruptcy(currentPlayer.id, ownerId);
            } else {
              addLog(`${currentPlayer.name} paid -$${owed} rent to ${ownerName} (+$${owed}) on ${tileName}.`);
            }
          } else if (res && res.ok === false) {
            addLog(`⚠️ Could not settle rent: ${res.error || "Unknown error."}`);
          }
        }
      );
    }
  };

  const endTurn = () => {
    if (!isMyTurn || winner || activeAuction || activeModal || privateCardModal) return;
    if (pendingRentDebt) {
      addLog(`⚠️ You owe $${pendingRentDebt.owed} rent to ${pendingRentDebt.ownerName}. Pay rent or declare bankruptcy first.`);
      return;
    }
    if (hasExtraTurn) {
      addLog("⚠️ You rolled doubles! Take your extra roll before ending your turn.");
      return;
    }
    if (gamePhase !== "ACTION" && gamePhase !== "END TURN") return;

    setConsecutiveDoubles(0);
    setHasExtraTurn(false);
    setHasRolledThisTurn(false);
    if (moveTimeoutRef.current !== null) {
      window.clearTimeout(moveTimeoutRef.current);
      moveTimeoutRef.current = null;
    }
    if (remoteMoveTimeoutRef.current !== null) {
      window.clearTimeout(remoteMoveTimeoutRef.current);
      remoteMoveTimeoutRef.current = null;
    }

    // Tell the server our turn is over. The SERVER decides whether that's legal
    // (only the player on turn may end it) and advances the authoritative turn
    // itself, broadcasting turn:changed so everyone repaints from truth. We do
    // NOT trust our local flag to decide who plays next.
    socketRef.current?.emit("turn:ended", { playerId: myPlayer?.id ?? currentPlayer?.id });

    if (!roomId) {
      setPlayers((prev) => {
        const currentIdx = prev.findIndex((p) => p.isCurrentPlayer);
        let nextIdx = currentIdx;
        let updated = prev;

        for (let i = 0; i < updated.length; i++) {
          nextIdx = (nextIdx + 1) % updated.length;
          if (updated[nextIdx].isBankrupt) continue;

          if (updated[nextIdx].isResting) {
            updated = updated.map((p) =>
              p.id === updated[nextIdx].id ? { ...p, isResting: false } : p
            );
            addLog(`${updated[nextIdx].name} rested and skipped this turn.`);
            continue;
          }

          return updated.map((p, idx) => ({ ...p, isCurrentPlayer: idx === nextIdx }));
        }

        return updated.map((p, idx) => ({ ...p, isCurrentPlayer: idx === nextIdx }));
      });
      setGamePhase("YOUR TURN");
    } else {
      setGamePhase("END TURN");
    }
    addLog("Turn ended.");
    // Leave the clock to the server: it will broadcast the next turnDeadline on
    // turn:changed. Resetting to a local 120s here would briefly show a number
    // the server never agreed to.
  };

  // Snap the displayed clock back to the full limit whenever the active player
  // changes or the game starts, so the label doesn't briefly show a stale value
  // before the server's deadline arrives (the interval below then takes over).
  // The countdown is DERIVED, not stored. `turnDeadline` is the server's
  // authoritative epoch ms; the ticking `clockNow` is the only local state, and
  // it exists purely to re-render once a second. Blanking the label when the turn
  // changes therefore needs no effect at all — a new deadline simply produces a
  // new value on the next render.

  // Turn timer display. The server owns the clock: it sends a `turnDeadline`
  // (epoch ms) whenever the turn changes, and it — not the client — eliminates
  // a player who lets the clock run out. Here we only RENDER the remaining time
  // from that deadline, so every client shows the same countdown.
  useEffect(() => {
    if (!isGameStarted || winner) return;
    // Re-render once a second so the derived label advances. This interval makes
    // NO decision of its own: it does not end a turn, and it cannot extend one.
    const interval = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [isGameStarted, winner]);

  // The displayed seconds. Derived on every render from the server's deadline and
  // the local clock — never stored, so it cannot drift from the deadline it is
  // supposed to represent. `null` means "no authoritative deadline yet", which
  // the label renders as a placeholder rather than inventing a countdown.
  const turnTimeLeft =
    turnDeadline === null ? null : Math.max(0, Math.round((turnDeadline - clockNow) / 1000));

  // NOTE: there is deliberately NO client-side timeout handler anymore. Expiry
  // is enforced server-side; the server eliminates the idle player and sends
  // player:bankrupt + turn:changed, which the listeners apply. The countdown
  // above renders the server's deadline and never drives elimination itself.

  // This effect is no longer needed since we handle timeout by eliminating the player

  const buyProperty = (tile: Tile) => {
    const buyer = roomId ? myPlayer : currentPlayer;
    if (winner || !buyer || (roomId && !isMyTurn) || !OWNABLE_TYPES.has(tile.type) || propertyOwnership[tile.id]) return;
    if (buyer.position !== tile.id) return;
    const cost = parsePrice(tile.price);
    if (cost === null || cost <= 0 || buyer.money < cost) return;

    setPlayers((prev) =>
      prev.map((p) => (p.id === buyer.id ? { ...p, money: p.money - cost } : p))
    );
    setPropertyOwnership((prev) => ({ ...prev, [tile.id]: buyer.id }));
    addLog(`${buyer.name} bought ${tile.name} for -${tile.price}`);
    // The server does NOT read this price — it charges its own authoritative
    // price from backend/game/board.js. It is sent only so the broadcast payload
    // carries the display value for peers.
    socketRef.current?.emit("property:bought", { tileId: tile.id, playerId: buyer.id, actionId: newActionId() });
    setActiveModal(null);
    setPrivateCardModal(null);
    setShowPrivateCardPopup(false);
  };

  // ================= TRADE & NEGOTIATION HANDLERS =================
  const openCreateTradeModal = (targetPlayerId?: number) => {
    const actor = myPlayer || currentPlayer;
    if (!actor || alivePlayers.length <= 1) return;
    const defaultTarget =
      targetPlayerId && targetPlayerId !== actor.id
        ? targetPlayerId
        : alivePlayers.find((p) => p.id !== actor.id)?.id || null;

    setTradeDraftTargetId(defaultTarget);
    setTradeDraftOfferedMoney(0);
    setTradeDraftRequestedMoney(0);
    setTradeDraftOfferedPropIds([]);
    setTradeDraftRequestedPropIds([]);
    setNegotiatingTradeId(null);
    setActiveTradeModal("create");
  };

  const handleSendTrade = () => {
    const actor = myPlayer || currentPlayer;
    if (!actor || !tradeDraftTargetId) return;
    const targetPlayer = players.find((p) => p.id === tradeDraftTargetId);
    if (!targetPlayer) return;

    if (
      tradeDraftOfferedMoney === 0 &&
      tradeDraftRequestedMoney === 0 &&
      tradeDraftOfferedPropIds.length === 0 &&
      tradeDraftRequestedPropIds.length === 0
    ) {
      addLog("⚠️ Trade offer cannot be completely empty.");
      return;
    }

    if (actor.money < tradeDraftOfferedMoney) {
      addLog(`⚠️ You don't have $${tradeDraftOfferedMoney.toLocaleString()} to offer.`);
      return;
    }

    if (targetPlayer.money < tradeDraftRequestedMoney) {
      addLog(`⚠️ ${targetPlayer.name} doesn't have $${tradeDraftRequestedMoney.toLocaleString()}.`);
      return;
    }

    if (negotiatingTradeId) {
      const previousTrade = trades.find((t) => t.id === negotiatingTradeId) || null;
      const updatedTrade: TradeProposal = {
        id: negotiatingTradeId,
        initiatorId: actor.id,
        targetId: tradeDraftTargetId,
        initiatorMoney: tradeDraftOfferedMoney,
        targetMoney: tradeDraftRequestedMoney,
        initiatorPropertyIds: tradeDraftOfferedPropIds,
        targetPropertyIds: tradeDraftRequestedPropIds,
        status: "pending",
        createdAt: Date.now(),
        lastModifiedBy: actor.id,
      };

      setTrades((prev) => prev.map((t) => (t.id === negotiatingTradeId ? updatedTrade : t)));
      socketRef.current?.emit("trade:updated", updatedTrade, (res: { ok?: boolean; error?: string } | null) => {
        if (res && res.ok === false) {
          if (previousTrade) {
            setTrades((prev) => prev.map((t) => (t.id === updatedTrade.id ? previousTrade : t)));
          }
          addLog(`⚠️ Trade counter-offer rejected: ${res.error || "Invalid trade."}`);
        }
      });
      addLog(`🔄 ${actor.name} sent a counter-offer to ${targetPlayer.name}!`);
    } else {
      const newTrade: TradeProposal = {
        id: `trade-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        initiatorId: actor.id,
        targetId: tradeDraftTargetId,
        initiatorMoney: tradeDraftOfferedMoney,
        targetMoney: tradeDraftRequestedMoney,
        initiatorPropertyIds: tradeDraftOfferedPropIds,
        targetPropertyIds: tradeDraftRequestedPropIds,
        status: "pending",
        createdAt: Date.now(),
        lastModifiedBy: actor.id,
      };

      setTrades((prev) => [newTrade, ...prev]);
      socketRef.current?.emit("trade:created", newTrade, (res: { ok?: boolean; error?: string } | null) => {
        if (res && res.ok === false) {
          setTrades((prev) => prev.filter((t) => t.id !== newTrade.id));
          addLog(`⚠️ Trade offer rejected: ${res.error || "Invalid trade."}`);
        }
      });
      addLog(`🤝 ${actor.name} proposed a trade to ${targetPlayer.name}!`);
    }

    setActiveTradeModal(null);
    setNegotiatingTradeId(null);
  };

  const handleAcceptTrade = (tradeId: string) => {
    const trade = trades.find((t) => t.id === tradeId);
    if (!trade || trade.status !== "pending") return;

    const p1 = players.find((p) => p.id === trade.initiatorId);
    const p2 = players.find((p) => p.id === trade.targetId);
    if (!p1 || !p2) return;

    if (p1.money < trade.initiatorMoney) {
      addLog(`⚠️ Trade failed: ${p1.name} doesn't have enough cash.`);
      return;
    }
    if (p2.money < trade.targetMoney) {
      addLog(`⚠️ Trade failed: ${p2.name} doesn't have enough cash.`);
      return;
    }

    for (const propId of trade.initiatorPropertyIds) {
      if (propertyOwnership[propId] !== p1.id) {
        addLog("⚠️ Trade failed: property ownership changed.");
        return;
      }
    }
    for (const propId of trade.targetPropertyIds) {
      if (propertyOwnership[propId] !== p2.id) {
        addLog("⚠️ Trade failed: property ownership changed.");
        return;
      }
    }

    const acceptedTrade: TradeProposal = { ...trade, status: "accepted" };
    const applyAcceptedLocally = (serverInitiatorMoney?: number | null, serverTargetMoney?: number | null) => {
      setPlayers((prev) =>
        prev.map((p) => {
          if (p.id === p1.id) {
            return {
              ...p,
              money: typeof serverInitiatorMoney === "number" ? serverInitiatorMoney : p.money - trade.initiatorMoney + trade.targetMoney,
            };
          }
          if (p.id === p2.id) {
            return {
              ...p,
              money: typeof serverTargetMoney === "number" ? serverTargetMoney : p.money - trade.targetMoney + trade.initiatorMoney,
            };
          }
          return p;
        })
      );
      setPropertyOwnership((prev) => {
        const next = { ...prev };
        for (const id of trade.initiatorPropertyIds) next[id] = p2.id;
        for (const id of trade.targetPropertyIds) next[id] = p1.id;
        return next;
      });
      setTrades((prev) => prev.map((t) => (t.id === tradeId ? acceptedTrade : t)));
      addLog(`🎉 Trade completed between ${p1.name} and ${p2.name}!`);
      setActiveTradeModal(null);
    };

    if (socketRef.current?.connected && roomId) {
      socketRef.current.emit(
        "trade:accepted",
        { trade: acceptedTrade, actionId: newActionId() },
        (res: { ok?: boolean; initiatorMoney?: number | null; targetMoney?: number | null; error?: string } | null) => {
          if (res && res.ok === false) {
            addLog(`⚠️ Trade failed: ${res.error || "Trade rejected by server."}`);
            return;
          }
          applyAcceptedLocally(res?.initiatorMoney, res?.targetMoney);
        }
      );
      return;
    }

    applyAcceptedLocally();
  };

  const handleDeclineTrade = (tradeId: string) => {
    const trade = trades.find((t) => t.id === tradeId);
    if (!trade) return;
    const target = players.find((p) => p.id === trade.targetId);
    const initiator = players.find((p) => p.id === trade.initiatorId);

    setTrades((prev) => prev.map((t) => (t.id === tradeId ? { ...t, status: "rejected" } : t)));
    socketRef.current?.emit("trade:rejected", { tradeId });
    addLog(`❌ ${target?.name || "Player"} declined the trade from ${initiator?.name || "Player"}.`);
    setActiveTradeModal(null);
  };

  const handleCancelTrade = (tradeId: string) => {
    const trade = trades.find((t) => t.id === tradeId);
    if (!trade) return;
    const initiator = players.find((p) => p.id === trade.initiatorId);

    setTrades((prev) => prev.filter((t) => t.id !== tradeId));
    socketRef.current?.emit("trade:cancelled", { tradeId });
    addLog(`🗑️ ${initiator?.name || "Player"} cancelled their trade proposal.`);
    setActiveTradeModal(null);
  };

  const handleStartNegotiation = (trade: TradeProposal) => {
    const isViewerTarget = currentPlayer?.id === trade.targetId;
    const otherPartnerId = isViewerTarget ? trade.initiatorId : trade.targetId;

    setTradeDraftTargetId(otherPartnerId);
    if (isViewerTarget) {
      setTradeDraftOfferedMoney(trade.targetMoney);
      setTradeDraftRequestedMoney(trade.initiatorMoney);
      setTradeDraftOfferedPropIds([...trade.targetPropertyIds]);
      setTradeDraftRequestedPropIds([...trade.initiatorPropertyIds]);
    } else {
      setTradeDraftOfferedMoney(trade.initiatorMoney);
      setTradeDraftRequestedMoney(trade.targetMoney);
      setTradeDraftOfferedPropIds([...trade.initiatorPropertyIds]);
      setTradeDraftRequestedPropIds([...trade.targetPropertyIds]);
    }

    setNegotiatingTradeId(trade.id);
    setActiveTradeModal("create");
  };

  const handleSendChatMessage = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!chatInput.trim()) return;

    const sender = myPlayer || currentPlayer || players[0];
    const newMsg: ChatMessage = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      senderId: sender?.id || 1,
      senderName: sender?.name || `Player ${sender?.id || 1}`,
      senderColor: sender?.color || "#a855f7",
      text: chatInput.trim(),
      timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    };

    setChatMessages((prev) => [...prev, newMsg]);
    setChatInput("");

    if (socketRef.current) {
      socketRef.current.emit("chat:message", newMsg);
    }
  };

  // ================= AUCTION SYSTEM HANDLERS =================
  const startAuction = (tile: Tile) => {
    if (!enableAuction) return;
    const initiator = roomId ? myPlayer : currentPlayer;
    if (!initiator || (roomId && !isMyTurn)) return;
    if (initiator.position !== tile.id || propertyOwnership[tile.id] !== undefined) return;

    const newAuction: AuctionState = {
      id: `auc-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      tileId: tile.id,
      currentBid: 2, // Starts at $2 per requirements
      highestBidderId: null,
      passedPlayerIds: [],
      timeLeft: 15,
    };

    setActiveModal(null);
    setPrivateCardModal(null);
    setShowPrivateCardPopup(false);

    if (socketRef.current?.connected && roomId) {
      socketRef.current.emit(
        "auction:start",
        { playerId: initiator.id, auction: newAuction },
        (res: { ok: boolean; auction?: AuctionState; error?: string; code?: string } | null) => {
          if (res && res.ok) {
            setActiveAuction(res.auction ?? newAuction);
            addLog(`🔨 AUCTION STARTED for ${tile.name}! Bidding starts at $2.`);
          } else if (res && res.ok === false) {
            addLog(`⚠️ Auction refused: ${res.error || res.code || "unknown reason"}`);
          }
        }
      );
      return;
    }

    setActiveAuction(newAuction);
    addLog(`🔨 AUCTION STARTED for ${tile.name}! Bidding starts at $2.`);
  };

  // Wrapped in useCallback so its identity is stable across renders.
  //
  // NOTE: this handler deliberately does NOT touch `socketRef`. It RETURNS the
  // updated auction for the caller to emit, so the ref read stays in the click
  // path (the BidButton's own handler) rather than in anything the render body
  // closes over.
  //
  // Dependencies are the individual VALUES the body reads, not the `activeAuction`
  // / `myPlayer` objects: those are rebuilt by useMemo on every roster or
  // auction update, so depending on the objects would rebuild this callback
  // constantly.
  const handlePlaceBid = useCallback(
    (increment: number): AuctionState | null => {
      const bidder = myPlayer;
      if (!activeAuction || !bidder) return null;
      const { currentBid, highestBidderId, tileId } = activeAuction;
      const { id: bidderId, name: bidderName, money } = bidder;

      const newBidAmount = currentBid + increment;

      if (money < newBidAmount) {
        addLog(`⚠️ You don't have $${newBidAmount.toLocaleString()} to bid.`);
        return null;
      }

      if (highestBidderId === bidderId) {
        addLog("⚠️ You are already the highest bidder!");
        return null;
      }

    const updatedAuction: AuctionState = {
      ...activeAuction,
      currentBid: newBidAmount,
      highestBidderId: bidderId,
      timeLeft: 15, // Reset timer to 15s on new bid
    };

      setActiveAuction(updatedAuction);
      addLog(`🔨 ${bidderName} bid $${newBidAmount} on ${BOARD_TILES.find((t) => t.id === tileId)?.name || "property"}!`);
      // Hand the updated auction back so the CALLER emits it. Keeping the socket
      // out of this function is what keeps it safe to reference from render.
      return updatedAuction;
    },
    [activeAuction, myPlayer, addLog]
  );

  const handlePassAuction = () => {
    const passer = myPlayer;
    if (!activeAuction || !passer) return;
    if (activeAuction.passedPlayerIds.includes(passer.id)) return;

    const updatedPassed = [...activeAuction.passedPlayerIds, passer.id];
    const updatedAuction: AuctionState = {
      ...activeAuction,
      passedPlayerIds: updatedPassed,
    };

    setActiveAuction(updatedAuction);
    socketRef.current?.emit("auction:pass", { auction: updatedAuction });
    addLog(`❌ ${passer.name} passed on the auction.`);

    const remainingActive = alivePlayers.filter((p) => !updatedPassed.includes(p.id));
    if (
      remainingActive.length === 0 ||
      (remainingActive.length === 1 && activeAuction.highestBidderId === remainingActive[0].id)
    ) {
      handleEndAuction(updatedAuction);
    }
  };

  // Place a bid and tell the server. Defined with useCallback (not inline in the
  // JSX) so the ref read happens in a stable handler rather than in a closure
  // created during render — React forbids reading a ref while rendering.
  const handleBidClick = useCallback(
    (increment: number) => {
      const updated = handlePlaceBid(increment);
      if (updated) socketRef.current?.emit("auction:bid", { auction: updated });
      return updated;
    },
    [handlePlaceBid]
  );

  // A client can end an auction ONLY in the sane short-circuit case where the
  // last rival passed (see handlePassAuction). It just asks the server to end it;
  // the single `auction:end` LISTENER settles ownership + winner's money + log,
  // so there is exactly one settlement path whether the auction ends by this
  // request or by the server's own timer. No local settling here — that would
  // double-charge the winner now that the listener does it.
  const handleEndAuction = (auctionToEnd: AuctionState) => {
    socketRef.current?.emit("auction:end", { auction: auctionToEnd });
  };

  // NOTE: there is deliberately NO client-side auction countdown clock here.
  // The server owns the auction timer (Room.startAuctionTimer) and broadcasts
  // `auction:tick` every second plus the auto-end `auction:end` on expiry, so the
  // client only mirrors those payloads (see the auction:tick listener). A second
  // local clock would be drift-prone duplicate logic racing the authoritative
  // server, exactly what we avoid for turn timing.

  const upgradeHouse = (tileId: number) => {
    if (!currentPlayer) return;
    const tile = BOARD_TILES.find((t) => t.id === tileId);
    if (!tile || !PROPERTY_TYPES.has(tile.type) || propertyOwnership[tileId] !== currentPlayer.id) return;

    // Monopoly rule check
    const groupTiles = BOARD_TILES.filter((t) => t.type === tile.type);
    const hasMonopoly = groupTiles.every((t) => propertyOwnership[t.id] === currentPlayer.id);
    if (!hasMonopoly) {
      addLog("You must own all properties in this color group to build.");
      return;
    }

    const currentHouses = propertyHouses[tileId] || 0;
    if (currentHouses >= 5) return;

    // Even-building rule check
    const hasUneven = groupTiles.some((t) => t.id !== tileId && (propertyHouses[t.id] || 0) < currentHouses);
    if (hasUneven) {
      addLog("Cannot build: another property in this color group has fewer houses.");
      return;
    }

    // Bank building supply check
    let housesInUse = 0;
    let hotelsInUse = 0;
    Object.values(propertyHouses).forEach((h) => {
      const cnt = Number(h) || 0;
      if (cnt >= 1 && cnt <= 4) housesInUse += cnt;
      else if (cnt === 5) hotelsInUse += 1;
    });
    if (currentHouses < 4 && housesInUse >= 32) {
      addLog("No houses available in the bank.");
      return;
    }
    if (currentHouses === 4 && hotelsInUse >= 12) {
      addLog("No hotels available in the bank.");
      return;
    }

    const cost = currentHouses === 4 ? tile.hotelCost || 200 : tile.houseCost || 100;
    if (currentPlayer.money < cost) {
      addLog("Not enough money.");
      return;
    }

    if (socketRef.current && roomId) {
      socketRef.current.emit(
        "house:upgraded",
        { tileId, houses: currentHouses + 1, playerId: currentPlayer.id, actionId: newActionId() },
        (res: { ok: boolean; houses?: number; cost?: number; money?: number; error?: string }) => {
          if (!res?.ok) {
            addLog(`⚠️ Upgrade refused: ${res?.error || "Cannot upgrade property."}`);
            return;
          }
          const nextHouses = typeof res.houses === "number" ? res.houses : currentHouses + 1;
          const paidCost = typeof res.cost === "number" ? res.cost : cost;
          setPlayers((prev) =>
            prev.map((p) =>
              p.id === currentPlayer.id
                ? { ...p, money: typeof res.money === "number" ? res.money : p.money - paidCost }
                : p
            )
          );
          setPropertyHouses((prev) => ({ ...prev, [tileId]: nextHouses }));
          addLog(`${currentPlayer.name} built on ${tile.name} (-$${paidCost})`);
        }
      );
      return;
    }

    setPlayers((prev) =>
      prev.map((p) => (p.id === currentPlayer.id ? { ...p, money: p.money - cost } : p))
    );
    setPropertyHouses((prev) => ({ ...prev, [tileId]: currentHouses + 1 }));
    addLog(`${currentPlayer.name} built on ${tile.name} (-$${cost})`);
  };

  // Requests only: the server calculates the refund and broadcasts the resulting
  // balance, ownership and house count. No optimistic local economy changes.
  const sellPropertyEntirely = (tileId: number) => {
    if (!currentPlayer || propertyOwnership[tileId] !== currentPlayer.id) return;
    const tile = BOARD_TILES.find((t) => t.id === tileId);
    if (tile && PROPERTY_TYPES.has(tile.type)) {
      const groupTiles = BOARD_TILES.filter((t) => t.type === tile.type);
      const anyHousesInGroup = groupTiles.some((t) => (propertyHouses[t.id] || 0) > 0);
      if (anyHousesInGroup) {
        addLog("Sell all houses in this color group before selling the property card.");
        return;
      }
    }
    socketRef.current?.emit("property:sold", { tileId, playerId: currentPlayer.id, actionId: newActionId() },
      (res: { ok: boolean; refund?: number; error?: string }) => {
        if (!res?.ok) { addLog(res?.error || "Could not sell property."); return; }
        addLog(`${currentPlayer.name} sold ${tile?.name || "property"} back to the bank (+$${res.refund})`);
        setActiveModal(null);
      });
  };

  const mortgageProperty = (tileId: number) => {
    if (!currentPlayer || propertyOwnership[tileId] !== currentPlayer.id) return;
    const tile = BOARD_TILES.find((t) => t.id === tileId);
    socketRef.current?.emit(
      "property:mortgaged",
      { tileId, playerId: currentPlayer.id, actionId: newActionId() },
      (res: { ok: boolean; mortgageValue?: number; money?: number; error?: string }) => {
        if (!res?.ok) {
          addLog(res?.error || "Could not mortgage property.");
          return;
        }
        addLog(`🏦 ${currentPlayer.name} mortgaged ${tile?.name || "property"} (+$${res.mortgageValue})`);
      }
    );
  };

  const unmortgageProperty = (tileId: number) => {
    if (!currentPlayer || propertyOwnership[tileId] !== currentPlayer.id) return;
    const tile = BOARD_TILES.find((t) => t.id === tileId);
    socketRef.current?.emit(
      "property:unmortgaged",
      { tileId, playerId: currentPlayer.id, actionId: newActionId() },
      (res: { ok: boolean; unmortgageCost?: number; money?: number; error?: string }) => {
        if (!res?.ok) {
          addLog(res?.error || "Could not unmortgage property.");
          return;
        }
        addLog(`🔓 ${currentPlayer.name} lifted mortgage on ${tile?.name || "property"} (-$${res.unmortgageCost})`);
      }
    );
  };

  const downgradeHouse = (tileId: number) => {
    if (!currentPlayer || propertyOwnership[tileId] !== currentPlayer.id || !(propertyHouses[tileId] > 0)) return;
    const tile = BOARD_TILES.find((t) => t.id === tileId);
    socketRef.current?.emit("house:sold", { tileId, playerId: currentPlayer.id, actionId: newActionId() },
      (res: { ok: boolean; refund?: number; error?: string }) => {
        if (!res?.ok) { addLog(res?.error || "Could not sell house."); return; }
        addLog(`${currentPlayer.name} sold a house on ${tile?.name || "property"} (+$${res.refund})`);
      });
  };

  const getTilePosition = (index: number) => {
    if (index <= 10) return { gridRow: 11, gridColumn: 11 - index, orientation: "bottom" };
    if (index <= 19) return { gridRow: 21 - index, gridColumn: 1, orientation: "left" };
    if (index <= 30) return { gridRow: 1, gridColumn: index - 19, orientation: "top" };
    if (index <= 39) return { gridRow: index - 29, gridColumn: 11, orientation: "right" };
    return { gridRow: 1, gridColumn: 1, orientation: "none" };
  };

  const getTileOwner = (tileId: number) => {
    const ownerId = propertyOwnership[tileId];
    return ownerId ? players.find((p) => p.id === ownerId) : undefined;
  };

  const getTransparentColor = (hex: string, alpha: string) => `${hex}${alpha}`;

  // Styling for the property-auction info card. It follows the SAME colour
  // convention as an owned tile on the board, but the colour SOURCE adapts:
  //   - no highest bidder yet -> the plain dark game-theme card colour (the
  //     card is deliberately NOT colourful until someone actually bids)
  //   - a highest bidder      -> THAT bidder's colour, with a soft glow border
  // Uses getTransparentColor so the tint matches the owner-tint look exactly.
  // The accent colour the auction UI pulses with. It follows the game theme
  // (violet/indigo) until a bid exists, then adopts the highest bidder's colour
  // so the whole modal reads as one living, themed panel.
  const auctionAccent = (bidder: Player | undefined): string =>
    bidder ? bidder.color : "#8b5cf6"; // violet-500 fallback = the game theme
  const auctionCardStyle = (bidder: Player | undefined): React.CSSProperties => {
    if (!bidder) {
      return {
        backgroundColor: "#161226",
        borderColor: "rgba(168,85,247,0.30)",
        // Soft, low-key glow so the idle card still feels part of the theme.
        boxShadow: "0 0 1.4vmin rgba(168,85,247,0.22)",
      };
    }
    return {
      backgroundColor: getTransparentColor(bidder.color, "1f"),
      borderColor: getTransparentColor(bidder.color, "90"),
      // Soft glow: a wide, faint halo + a crisp 0.5vmin ring + a gentle inset
      // wash — the same recipe used for an owned board tile.
      boxShadow: `0 0 1.8vmin ${bidder.color}66, 0 0 0.5vmin ${bidder.color}, inset 0 0 1vmin ${bidder.color}22`,
    };
  };

  const handleTileClick = (tile: Tile) => {
    if (tile.type === "card") {
      setSpecialModal(tile.name === "TREASURE" ? "treasure" : "surprise");
      return;
    }
    if (tile.type === "tax") {
      setSpecialModal("tax");
      return;
    }
    if (tile.id === 20) {
      setSpecialModal("resthouse");
      return;
    }
    if (tile.type !== "corner") setActiveModal(tile);
  };

  // Small reusable rendering of a player's board token face, sized down
  // for use in the sidebars - mirrors the same happy/flat expression logic
  // used on the actual board tokens, so a mood change updates everywhere
  // this player's face appears at once.
  // The player token/piece graphic. This is THE shared token renderer: the board
  // pieces, the sidebar roster AND the colour picker all draw through it, so a
  // token can never look like one thing on the board and another in the picker.
  //
  // `player` may be a full Player or any object carrying the fields used here
  // (color, mood, isCurrentPlayer, id) — the picker passes a lightweight stand-in
  // so it can preview a colour the player doesn't hold yet.
  const renderPlayerFace = (
    player: Pick<Player, "color" | "mood" | "isCurrentPlayer" | "id">,
    size: string,
    opts: { dimmed?: boolean; glow?: boolean } = {}
  ) => (
    <div
      className="relative flex shrink-0 items-center justify-center rounded-full transition-all"
      style={{
        height: size,
        width: size,
        background: `radial-gradient(circle at 30% 24%, ${player.color}ff, ${player.color}ee 42%, ${player.color} 68%, #00000066 100%)`,
        border: `0.09vmin solid ${player.color}`,
        // `dimmed` is the "someone already took this colour" look: desaturated and
        // faded, matching how a disabled swatch reads elsewhere in the UI.
        opacity: opts.dimmed ? 0.28 : 1,
        filter: opts.dimmed ? "grayscale(1)" : undefined,
        boxShadow: opts.dimmed
          ? "none"
          : player.isCurrentPlayer || opts.glow
            ? `0 0 1.8vmin ${player.color}cc, 0 0 0.5vmin ${player.color}, 0 0.7vmin 1.3vmin rgba(0,0,0,0.75), inset 0 0.25vmin 0.35vmin rgba(255,255,255,0.45), inset 0 -0.3vmin 0.4vmin rgba(0,0,0,0.35)`
            : `0 0 0.6vmin ${player.color}aa, 0 0.5vmin 1vmin rgba(0,0,0,0.65), inset 0 0.22vmin 0.3vmin rgba(255,255,255,0.35), inset 0 -0.25vmin 0.35vmin rgba(0,0,0,0.3)`,
        animation:
          !opts.dimmed && (player.isCurrentPlayer || opts.glow)
            ? `tokenGlow 1.4s ease-in-out infinite ${(player.id % 4) * 0.15}s`
            : undefined,
      }}
    >
      <div
        className="pointer-events-none absolute left-[16%] top-[12%] h-[38%] w-[38%] rounded-full opacity-80"
        style={{ background: "radial-gradient(circle, rgba(255,255,255,0.95), rgba(255,255,255,0) 70%)" }}
      />
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        {player.mood === "flat" ? (
          <>
            <div className="flex gap-[0.4vmin]">
              <div className="h-[0.22vmin] w-[0.6vmin] rounded-full bg-white/95" />
              <div className="h-[0.22vmin] w-[0.6vmin] rounded-full bg-white/95" />
            </div>
            <div className="mt-[0.22vmin] h-[0.22vmin] w-[0.9vmin] rounded-full bg-white/85" />
          </>
        ) : (
          <>
            <div className="flex gap-[0.4vmin]">
              <div className="h-[0.44vmin] w-[0.44vmin] rounded-full bg-white/95" />
              <div className="h-[0.44vmin] w-[0.44vmin] rounded-full bg-white/95" />
            </div>
            <div className="mt-[0.08vmin] h-[0.36vmin] w-[0.68vmin] rounded-b-full border-b-[0.14vmin] border-l-[0.14vmin] border-r-[0.14vmin] border-white/85 bg-transparent" />
          </>
        )}
      </div>
    </div>
  );

  return (
    <main className="flex h-[100dvh] max-h-[100dvh] w-full flex-col items-center justify-start overflow-hidden lg:h-screen lg:flex-row lg:overflow-hidden bg-[#050508] bg-[radial-gradient(ellipse_at_center,_var(--tw-gradient-stops))] from-[#110d1c] to-[#050508] p-1.5 md:p-[1vmin] font-sans">
      <style jsx global>{`
        @keyframes tokenBounce {
          0%, 100% { transform: translateY(0) scale(1); }
          50% { transform: translateY(-18%) scale(1.06); }
        }
        @keyframes tokenGlow {
          0%, 100% { filter: brightness(1); }
          50% { filter: brightness(1.3); }
        }
        @keyframes tokenIdle {
          0%, 100% { transform: translateY(0); }
          50% { transform: translateY(-8%); }
        }
        @keyframes nameDodge {
          0% { transform: translateY(0); }
          35% { transform: translateY(160%); }
          100% { transform: translateY(0); }
        }
        @keyframes jailRattle {
          0%, 100% { transform: translateX(0) rotate(0deg); }
          20% { transform: translateX(-6%) rotate(-4deg); }
          40% { transform: translateX(5%) rotate(3deg); }
          60% { transform: translateX(-4%) rotate(-3deg); }
          80% { transform: translateX(3%) rotate(2deg); }
        }
        @keyframes jailBreak {
          0% { transform: scale(1) rotate(0deg); }
          35% { transform: scale(1.45) rotate(-12deg); }
          60% { transform: scale(1.2) rotate(10deg); }
          80% { transform: scale(1.08) rotate(-5deg); }
          100% { transform: scale(1) rotate(0deg); }
        }
        /* A swatch that lost the race for its colour shakes once, so the loser
           gets an unmistakable "no" beyond the disabled/greyed state. */
        @keyframes swatchShake {
          0%, 100% { transform: translateX(0); }
          20% { transform: translateX(-0.7vmin) rotate(-3deg); }
          40% { transform: translateX(0.7vmin) rotate(3deg); }
          60% { transform: translateX(-0.5vmin) rotate(-2deg); }
          80% { transform: translateX(0.5vmin) rotate(2deg); }
        }
        .swatch-shake { animation: swatchShake 0.55s ease-in-out; }
        @keyframes inviteJoinGlow {
          0%, 100% {
            box-shadow: 0 0 18px rgba(34, 211, 238, 0.85), 0 0 38px rgba(16, 185, 129, 0.55);
          }
          50% {
            box-shadow: 0 0 28px rgba(34, 211, 238, 1), 0 0 56px rgba(16, 185, 129, 0.85);
          }
        }
        .invite-join-glow { animation: inviteJoinGlow 1.8s ease-in-out infinite; }
      `}</style>

      {/* ================= LOBBY GATE =================
          The board is only meaningful once you're inside a room, so the
          lobby covers it until then. Creating or joining a room is what
          actually puts this socket into a Socket.io room server-side —
          without it every game event would be dropped. */}
      {!roomId && !isRestoringSession && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-[#050508]/95 p-3 backdrop-blur-sm overflow-y-auto">
          <div className="w-full max-w-[400px] md:w-[46vmin] max-h-[94dvh] overflow-y-auto my-auto rounded-2xl md:rounded-[1.8vmin] border border-purple-400/25 bg-[#0f0c16] p-5 md:p-[3vmin] shadow-[0_0_5vmin_rgba(139,92,246,0.55),0_0_12vmin_rgba(139,92,246,0.3)]">
            <h1 className="text-center text-2xl md:text-[3vmin] font-black uppercase tracking-widest text-white">
              Monopoly
            </h1>
            <p className="mt-1 md:mt-[0.6vmin] text-center text-xs md:text-[1.2vmin] font-bold uppercase tracking-widest text-gray-400">
              Play with friends in a private room
            </p>

            {/* Connection state — you can't create or join until this is on. */}
            <div className="mt-3 md:mt-[2vmin] flex items-center justify-center gap-2 md:gap-[0.7vmin]">
              <div
                className={`h-2.5 w-2.5 md:h-[1vmin] md:w-[1vmin] rounded-full ${isConnected
                    ? "animate-pulse bg-emerald-400 shadow-[0_0_1.6vmin_rgba(52,211,153,1),0_0_3.4vmin_rgba(52,211,153,0.7)]"
                    : "bg-red-500 shadow-[0_0_1.6vmin_rgba(239,68,68,1),0_0_3.4vmin_rgba(239,68,68,0.7)]"
                  }`}
              />
              <span className="text-xs md:text-[1.15vmin] font-bold text-gray-300">{connectionLabel}</span>
            </div>

            {/* The name is REQUIRED before either button works: it's bound to the
                player record server-side along with the session token, so the
                server knows who this seat is from the very first event. */}
            <div className="mt-3 md:mt-[2vmin] flex flex-col gap-1.5 md:gap-[0.7vmin]">
              <label
                htmlFor="lobby-name"
                className="text-[11px] md:text-[1.05vmin] font-bold uppercase tracking-widest text-gray-400"
              >
                Enter your name
              </label>
              <input
                id="lobby-name"
                value={entryName}
                onChange={(e) => setEntryName(e.target.value.slice(0, PLAYER_NAME_MAX))}
                onKeyDown={(e) => {
                  // Enter from the name field submits the join form (the natural
                  // "I typed my name and code, go" gesture).
                  if (e.key === "Enter" && joinCode.trim()) handleJoinRoom();
                }}
                placeholder="YOUR NAME"
                maxLength={PLAYER_NAME_MAX}
                autoComplete="off"
                className="w-full rounded-xl md:rounded-[1vmin] border border-purple-400/50 bg-black/50 px-3 py-2.5 md:px-[1.4vmin] md:py-[1.2vmin] text-center text-base md:text-[1.5vmin] font-black text-white shadow-[0_0_2.2vmin_rgba(168,85,247,0.45)] placeholder:text-sm md:placeholder:text-[1.2vmin] placeholder:font-bold placeholder:tracking-normal placeholder:text-gray-600 focus:border-purple-300/80 focus:shadow-[0_0_3.4vmin_rgba(168,85,247,0.8)] focus:outline-none"
              />
              {!entryName.trim() && (
                <span className="text-center text-[10px] md:text-[1vmin] font-bold uppercase tracking-wider text-amber-300/80">
                  Required to create or join
                </span>
              )}
            </div>

            <button
              onClick={handleCreateRoom}
              disabled={!isConnected || lobbyBusy || !entryName.trim()}
              className="mt-3 md:mt-[2vmin] w-full flex items-center justify-center min-h-[48px] rounded-xl md:rounded-[1vmin] border border-emerald-400/60 bg-gradient-to-r from-emerald-500/30 to-teal-500/20 px-4 py-3 md:px-[2vmin] md:py-[1.3vmin] text-sm md:text-[1.5vmin] font-black uppercase tracking-wide text-white shadow-[0_0_2.4vmin_rgba(16,185,129,0.75),0_0_6vmin_rgba(16,185,129,0.4)] transition-all hover:scale-[1.02] hover:from-emerald-500/50 hover:to-teal-500/40 hover:shadow-[0_0_3.2vmin_rgba(16,185,129,0.95),0_0_9vmin_rgba(16,185,129,0.55)] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
            >
              Create a Room
            </button>

            <div className="my-3 md:my-[1.6vmin] flex items-center gap-2 md:gap-[1vmin]">
              <span className="h-[1px] md:h-[0.1vmin] flex-1 bg-white/12" />
              <span className="text-[10px] md:text-[1vmin] font-bold uppercase tracking-widest text-gray-500">or join</span>
              <span className="h-[1px] md:h-[0.1vmin] flex-1 bg-white/12" />
            </div>

            {inviteCode && (
              <div className="mb-2.5 md:mb-[1.2vmin] flex items-center justify-between rounded-xl border border-cyan-400/50 bg-cyan-500/15 px-3 py-2 md:px-[1.4vmin] md:py-[1vmin] text-cyan-200 shadow-[0_0_15px_rgba(34,211,238,0.2)]">
                <div className="flex items-center gap-1.5 md:gap-[0.6vmin]">
                  <span className="text-base md:text-[1.8vmin]">🎮</span>
                  <span className="text-xs md:text-[1.15vmin] font-bold">
                    Invited to Room <span className="font-mono font-black text-white">{inviteCode}</span>
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInviteCode(null);
                    setJoinCode("");
                    updateBrowserUrlWithRoom(null);
                  }}
                  title="Clear invite and enter a different room"
                  className="text-[10px] md:text-[0.9vmin] font-bold text-gray-400 hover:text-white underline cursor-pointer"
                >
                  Clear
                </button>
              </div>
            )}

            {(() => {
              const joinButtonState = computeJoinButtonState({
                inviteCode,
                joinCode,
                entryName,
                isConnected,
                lobbyBusy,
              });
              return (
                <form onSubmit={handleJoinRoom} className="flex gap-2 md:gap-[0.8vmin]">
                  <input
                    value={joinCode}
                    onChange={(e) => {
                      const val = e.target.value.toUpperCase().slice(0, 6);
                      setJoinCode(val);
                      if (inviteCode && val !== inviteCode) {
                        setInviteCode(null);
                      }
                    }}
                    placeholder="ROOM CODE"
                    maxLength={6}
                    className={`min-w-0 flex-1 rounded-xl md:rounded-[1vmin] border bg-black/50 px-3 py-2.5 md:px-[1.4vmin] md:py-[1.2vmin] text-center font-mono text-base md:text-[1.7vmin] font-black uppercase tracking-wider text-cyan-200 placeholder:text-xs md:placeholder:text-[1.2vmin] placeholder:tracking-normal placeholder:text-gray-600 focus:border-cyan-400/70 focus:outline-none ${
                      joinButtonState.isInvitePrefilled
                        ? "border-cyan-400/80 shadow-[0_0_1.8vmin_rgba(34,211,238,0.45)]"
                        : "border-white/15"
                    }`}
                  />
                  <button
                    type="submit"
                    disabled={joinButtonState.disabled}
                    data-invite-highlighted={joinButtonState.isHighlighted ? "true" : "false"}
                    className={`shrink-0 flex items-center justify-center min-h-[44px] rounded-xl md:rounded-[1vmin] px-5 py-2.5 md:px-[2vmin] md:py-[1.2vmin] text-sm md:text-[1.4vmin] font-black uppercase tracking-wide transition-all hover:scale-[1.02] active:scale-95 disabled:cursor-not-allowed cursor-pointer ${
                      joinButtonState.isHighlighted
                        ? "invite-join-glow border-2 border-cyan-300 bg-gradient-to-r from-cyan-500/45 to-emerald-500/40 text-white ring-2 ring-cyan-300/60 hover:from-cyan-400/60 hover:to-emerald-400/55 disabled:opacity-75"
                        : "border border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_2.2vmin_rgba(34,211,238,0.7),0_0_5.5vmin_rgba(34,211,238,0.35)] hover:bg-cyan-500/35 hover:shadow-[0_0_3vmin_rgba(34,211,238,0.9),0_0_8vmin_rgba(34,211,238,0.5)] disabled:opacity-40"
                    }`}
                  >
                    {joinButtonState.label}
                  </button>
                </form>
              );
            })()}

            {lobbyError && (
              <p className="mt-2.5 md:mt-[1.2vmin] rounded-lg md:rounded-[0.8vmin] border-red-500/40 bg-red-500/10 px-3 py-2 md:px-[1.2vmin] md:py-[0.8vmin] text-center text-xs md:text-[1.1vmin] font-bold text-red-300">
                {lobbyError}
              </p>
            )}
          </div>
        </div>
      )}

      {/* ================= COLOUR SELECTION SCREEN (dedicated full-screen step) =================
          Shown once we're in a room before entering the game view. Gated on roomId and
          !hasEnteredGame so the game board remains COMPLETELY HIDDEN until the player
          has picked a colour AND pressed "ENTER GAME".
          Which swatches are available comes from the SERVER roster (room:players),
          so a colour someone else already holds is disabled the moment they take it. */}
      {!!roomId && !isRestoringSession && (!hasEnteredGame || (!mySeat?.color && !identityLocked)) && (
        <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-[#030306] p-3 sm:p-4 md:p-[2vmin] overflow-y-auto">
          <div className="w-full max-w-[520px] md:w-[62vmin] max-h-[96dvh] overflow-y-auto my-auto rounded-3xl md:rounded-[2.2vmin] border border-purple-500/20 bg-[#0b0812] p-5 sm:p-6 md:p-[3.2vmin] shadow-[0_0_5vmin_rgba(139,92,246,0.38),0_0_12vmin_rgba(88,28,135,0.22)] backdrop-blur-md">
            <h1 className="text-center text-2xl sm:text-3xl md:text-[3.2vmin] font-black uppercase tracking-widest text-white drop-shadow-[0_0_2vmin_rgba(255,255,255,0.25)]">
              CHOOSE YOUR COLOR
            </h1>
            <p className="mt-1.5 md:mt-[0.8vmin] text-center text-xs md:text-[1.2vmin] font-bold uppercase tracking-widest text-gray-400">
              {entryName.trim() || "Player"} • Room {roomId}
            </p>
            <p className="mt-1 md:mt-[0.6vmin] text-center text-[11px] md:text-[1.05vmin] font-semibold text-gray-400">
              Select your token color to enter the game. Colors already taken are unavailable.
            </p>

            <div className="mt-5 md:mt-[2.4vmin] grid grid-cols-3 gap-2.5 sm:gap-3.5 md:gap-[1.5vmin]">
              {PLAYER_COLOR_PALETTE.map(({ name, hex }) => {
                const isTaken = takenColors.has(hex.toLowerCase());
                const isSelected = (selectedColor || myColor || "").toLowerCase() === hex.toLowerCase();
                const isConfirmedMine = (myColor || "").toLowerCase() === hex.toLowerCase();
                const shaking = colorShake === hex;
                return (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => !isTaken && handleSelectColor(hex)}
                    disabled={isTaken}
                    aria-label={isTaken ? `${name} taken` : isSelected ? `Selected color ${name}` : `Select color ${name}`}
                    title={isTaken ? "Taken by another player" : isSelected ? "Selected color" : `Choose ${name}`}
                    className={`group relative flex flex-col items-center justify-center gap-1.5 md:gap-[0.6vmin] min-h-[72px] sm:min-h-[82px] md:min-h-[10vmin] rounded-2xl md:rounded-[1.6vmin] border p-3 md:p-[1.2vmin] transition-all active:scale-95 ${shaking ? "swatch-shake" : ""} ${
                      isTaken
                        ? "cursor-not-allowed border-purple-950/60 bg-[#07050c] opacity-40"
                        : isSelected
                          ? "cursor-pointer border-purple-400/70 bg-purple-950/50 shadow-[0_0_2.8vmin_rgba(168,85,247,0.45)] scale-[1.04]"
                          : "cursor-pointer border-purple-500/15 bg-[#120d1d] hover:scale-[1.04] hover:border-purple-400/40 hover:bg-[#191229]"
                    }`}
                  >
                    {/* Token piece representation */}
                    <div className={`relative transition-transform ${!isTaken ? "group-hover:scale-110" : ""}`}>
                      {renderPlayerFace(
                        { color: hex, mood: "happy", isCurrentPlayer: false, id: 0 },
                        "clamp(42px, 8vmin, 62px)",
                        { dimmed: isTaken, glow: isSelected }
                      )}
                    </div>
                    <span
                      className={`text-center text-xs md:text-[1.1vmin] font-black uppercase leading-tight tracking-wide ${
                        isTaken ? "text-gray-600" : isSelected ? "text-white" : "text-gray-300"
                      }`}
                    >
                      {name}
                    </span>
                    <span
                      className={`text-[10px] md:text-[0.9vmin] font-bold uppercase tracking-wider ${
                        isTaken ? "text-red-400/80" : isConfirmedMine ? "text-emerald-300" : isSelected ? "text-purple-300" : "text-transparent"
                      }`}
                    >
                      {isTaken ? "Taken" : isConfirmedMine ? "Confirmed" : isSelected ? "Selected" : "—"}
                    </span>
                  </button>
                );
              })}
            </div>

            {colorError && (
              <p className="mt-3.5 md:mt-[1.8vmin] rounded-xl md:rounded-[1vmin] border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 md:px-[1.4vmin] md:py-[1vmin] text-center text-xs md:text-[1.15vmin] font-bold text-red-300">
                {colorError}
              </p>
            )}

            {/* ENTER GAME action button: displayed once a valid color is selected.
                Pressing ENTER GAME submits/confirms the selected color with the server
                and transitions to the game screen upon authoritative confirmation. */}
            <div className="mt-5 md:mt-[2.4vmin] flex flex-col gap-2 md:gap-[1vmin]">
              {selectedColor || myColor ? (
                <button
                  type="button"
                  onClick={handleEnterGame}
                  disabled={isEnteringGame}
                  className="w-full flex items-center justify-center min-h-[52px] rounded-xl md:rounded-[1.2vmin] border border-emerald-400/70 bg-gradient-to-r from-emerald-500/35 to-teal-500/25 px-5 py-3 md:px-[2vmin] md:py-[1.4vmin] text-sm md:text-[1.6vmin] font-black uppercase tracking-wider text-white shadow-[0_0_3vmin_rgba(16,185,129,0.7),0_0_7vmin_rgba(16,185,129,0.35)] transition-all hover:scale-[1.02] hover:from-emerald-500/55 hover:to-teal-500/40 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                >
                  {isEnteringGame ? "ENTERING GAME..." : "ENTER GAME"}
                </button>
              ) : (
                <div className="w-full rounded-xl md:rounded-[1.2vmin] border border-purple-500/15 bg-[#090710] px-4 py-3 md:px-[2vmin] md:py-[1.4vmin] text-center text-xs md:text-[1.2vmin] font-bold uppercase tracking-widest text-gray-500">
                  Select a color to continue
                </div>
              )}

              <button
                type="button"
                onClick={handleLeaveRoom}
                className="w-full text-center text-xs md:text-[1.1vmin] font-bold uppercase tracking-wider text-gray-500 hover:text-gray-300 transition-colors py-1 cursor-pointer"
              >
                ← Back to lobby
              </button>
            </div>
          </div>
        </div>
      )}

      {/* The actual Monopoly game board remains completely hidden until the player
          selects a color AND presses ENTER GAME (hasEnteredGame becomes true). */}
      {hasEnteredGame && (
        <>
          {/* Mobile Top Navigation Tabs (under 1024px) */}
          <div className="flex lg:hidden w-full items-center justify-between gap-1.5 p-1.5 bg-[#0f0c16]/95 border-b border-white/10 shrink-0 sticky top-0 z-[80] backdrop-blur-md">
        <button
          onClick={() => setMobileTab("board")}
          className={`flex-1 flex items-center justify-center min-h-[44px] py-2 px-1 text-xs sm:text-sm font-black uppercase rounded-xl border transition-all active:scale-95 cursor-pointer ${mobileTab === "board"
              ? "border-indigo-400 bg-indigo-500/20 text-indigo-200 shadow-[0_0_12px_rgba(99,102,241,0.4)]"
              : "border-white/10 bg-white/5 text-gray-300"
            }`}
        >
          🎲 Board
        </button>
        <button
          onClick={() => setMobileTab("players")}
          className={`flex-1 flex items-center justify-center min-h-[44px] py-2 px-1 text-xs sm:text-sm font-black uppercase rounded-xl border transition-all active:scale-95 cursor-pointer ${mobileTab === "players"
              ? "border-cyan-400 bg-cyan-500/20 text-cyan-200 shadow-[0_0_12px_rgba(6,182,212,0.4)]"
              : "border-white/10 bg-white/5 text-gray-300"
            }`}
        >
          ⚙️ Settings
        </button>
      </div>

      <div className="flex flex-col flex-1 min-h-0 w-full lg:flex-row lg:h-[96vmin] items-center justify-center gap-3 lg:gap-[1.6vmin]">
        {/* ================= LEFT SIDEBAR - PROPERTIES YOU OWN ================= */}
        {(() => {
          const sidebarPlayer = myPlayer || players[0];
          const myRecent = actionLog.filter((msg) => isBalanceRelevant(msg, sidebarPlayer.name)).slice(0, 5);
          const myProperties = BOARD_TILES.filter((t) => propertyOwnership[t.id] === sidebarPlayer.id);
          return (
        <div className="hidden lg:flex w-full max-w-[500px] lg:w-[32vmin] h-full max-h-full min-h-0 lg:max-h-[96vmin] flex-col self-center lg:self-start rounded-2xl lg:rounded-[1.4vmin] border border-white/10 bg-[#0f0c16]/95 p-3 lg:p-[1.1vmin] shadow-[0_0_2vmin_rgba(139,92,246,0.12)] overflow-y-auto">
          {/* Balance card - total cash on hand plus the player's own recent
              gains/losses (green for +, red for -), pulled straight out of
              the shared action log so it never drifts out of sync with it.
              Includes BOTH directions of money movement: things this player
              did themselves (bought/sold/paid tax) AND things other players
              did that affected them directly, like someone else paying them
              rent, so a payment received never fails to show up here. */}
          <div className="mb-2 md:mb-[1vmin] rounded-xl md:rounded-[1vmin] border border-white/10 bg-white/[0.05] p-2.5 md:p-[1vmin]">
            <div className="flex items-center justify-between px-1 md:px-[0.2vmin]">
              <span className="text-xs md:text-[1.15vmin] font-black uppercase tracking-widest text-gray-300">Balance</span>
              <span className="text-lg md:text-[1.9vmin] font-black tracking-tight text-emerald-400">
                ${sidebarPlayer.money.toLocaleString()}
              </span>
            </div>
            {myRecent.length > 0 && (
                <div className="mt-1.5 md:mt-[0.7vmin] flex flex-col gap-1 md:gap-[0.35vmin] border-t border-white/10 pt-1.5 md:pt-[0.6vmin]">
                  {myRecent.map((msg, i) => (
                    <p key={i} className="truncate px-1 md:px-[0.2vmin] text-xs md:text-[1.15vmin] font-semibold leading-snug text-gray-200">
                      {renderLogMessage(msg)}
                    </p>
                  ))}
                </div>
            )}
          </div>

          <div className="mb-2 md:mb-[0.8vmin] flex items-center gap-1.5 md:gap-[0.5vmin] px-1 md:px-[0.3vmin]">
            <span className="h-2.5 w-2.5 md:h-[1vmin] md:w-[1vmin] rounded-full" style={{ backgroundColor: sidebarPlayer.color }} />
            <h2 className="text-xs md:text-[1.4vmin] font-black uppercase tracking-widest text-white">My Properties</h2>
          </div>

          {myProperties.length === 0 ? (
                <p className="mt-2 md:mt-[1vmin] px-1 md:px-[0.3vmin] text-xs md:text-[1vmin] leading-snug text-gray-500">
                  You don&apos;t own any properties yet. Buy one when you land on it!
                </p>
            ) : (
              <div className="flex flex-col gap-2 md:gap-[0.8vmin]">
                {myProperties.map((tile) => {
                  const houses = propertyHouses[tile.id] || 0;
                  const isHotel = houses >= 5;
                  return (
                    <button
                      key={tile.id}
                      onClick={() => setActiveModal(tile)}
                      className="group flex w-full items-center gap-2.5 md:gap-[0.9vmin] rounded-xl md:rounded-[0.9vmin] border border-white/10 bg-white/[0.05] px-3 py-2.5 md:px-[0.9vmin] md:py-[0.9vmin] text-left transition-all duration-200 hover:scale-[1.02] hover:border-white/40 hover:bg-white/[0.1]"
                    >
                      {tile.countryCode ? (
                        <div className="h-5 w-7 md:h-[2.4vmin] md:w-[3.6vmin] shrink-0 overflow-hidden rounded md:rounded-[0.35vmin] border border-white/25 shadow-md">
                          <Flag code={tile.countryCode} className="h-full w-full object-cover" />
                        </div>
                      ) : (
                        <span className="shrink-0 text-base md:text-[2.2vmin] leading-none">
                          {tile.icon}
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs md:text-[1.25vmin] font-black uppercase leading-tight text-white">
                          {tile.name}
                        </div>
                        <div className="mt-0.5 md:mt-[0.3vmin] flex items-center gap-1.5 md:gap-[0.5vmin]">
                          <span className="text-xs md:text-[1.4vmin] font-black leading-none text-emerald-400">{tile.price}</span>
                          {propertyMortgaged[tile.id] && (
                            <span className="rounded bg-amber-950/90 px-1 py-0.5 text-[9px] md:text-[0.85vmin] font-black uppercase tracking-wider text-amber-300 border border-amber-500/50">
                              Mortgaged
                            </span>
                          )}
                          {PROPERTY_TYPES.has(tile.type) && houses > 0 && !propertyMortgaged[tile.id] && (
                            <span className="flex items-center text-[11px] md:text-[1.05vmin] leading-none" title={isHotel ? "Hotel" : `${houses} house(s)`}>
                              {isHotel ? "🏨" : "🏠"}
                              {!isHotel && houses > 1 ? <span className="ml-0.5 md:ml-[0.15vmin] text-[10px] md:text-[0.95vmin] text-gray-400">×{houses}</span> : null}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
          )}
        </div>
          );
        })()}

        {/* ================= CENTER COLUMN: PLAYERS BAR + BOARD + MOBILE HUD ================= */}
        <div
          className={`flex flex-col items-center justify-center gap-2 lg:gap-[0.8vmin] shrink-0 w-full max-w-[500px] lg:w-auto lg:max-w-none ${mobileTab === "board" ? "flex" : "hidden lg:flex"}`}
        >
          {/* Players bar directly above the board (visible on BOTH laptop and phone).
              Highlights the active turn player, labels the host with a HOST badge
              in front of their name, and clicking any player highlights all of their
              owned cards on the board. */}
          {(() => {
            const effectiveHostId = hostPlayerId ?? (roomRole === "host" && myPlayerId !== null ? myPlayerId : players[0]?.id ?? 1);
            return (
              <div className="flex w-full lg:w-[88vmin] shrink-0 flex-wrap items-center justify-center gap-1.5 lg:gap-[0.65vmin] rounded-2xl lg:rounded-[1.2vmin] border border-purple-500/25 bg-[#0f0c16]/95 px-2.5 py-2 lg:px-[1vmin] lg:py-[0.65vmin] shadow-[0_0_2.4vmin_rgba(139,92,246,0.2)]">
                {players.map((player) => {
                  const isPlaying = Boolean(player.isCurrentPlayer) && !player.isBankrupt;
                  const isSelected = selectedPlayerId === player.id;
                  const isHostPlayer = player.id === effectiveHostId;
                  return (
                    <button
                      key={player.id}
                      type="button"
                      onClick={() =>
                        setSelectedPlayerId((prev) => (prev === player.id ? null : player.id))
                      }
                      title={
                        isSelected
                          ? `Click to clear ${player.name}'s highlighted cards`
                          : `Click to highlight ${player.name}'s cards on the board`
                      }
                      className={`flex items-center gap-1.5 lg:gap-[0.5vmin] rounded-xl lg:rounded-[0.85vmin] border px-2.5 py-1.5 lg:px-[0.95vmin] lg:py-[0.45vmin] text-left transition-all cursor-pointer active:scale-95 ${
                        player.isBankrupt
                          ? "opacity-35 grayscale"
                          : isSelected
                            ? "ring-2 ring-white/80 scale-[1.03]"
                            : isPlaying
                              ? "scale-[1.03]"
                              : "hover:border-purple-400/50 hover:bg-white/[0.06]"
                      }`}
                      style={{
                        borderColor: isPlaying
                          ? `${player.color}ee`
                          : isSelected
                            ? "#ffffffcc"
                            : "rgba(168,85,247,0.22)",
                        backgroundColor: isPlaying
                          ? `${player.color}2b`
                          : isSelected
                            ? `${player.color}20`
                            : "rgba(255,255,255,0.03)",
                        boxShadow: isPlaying
                          ? `0 0 1.4vmin ${player.color}99, inset 0 0 0.6vmin ${player.color}33`
                          : isSelected
                            ? `0 0 1.2vmin ${player.color}66`
                            : undefined,
                      }}
                    >
                      <span
                        className={`h-2.5 w-2.5 lg:h-[0.95vmin] lg:w-[0.95vmin] shrink-0 rounded-full ${isPlaying ? "animate-pulse" : ""}`}
                        style={{
                          backgroundColor: player.color,
                          boxShadow: isPlaying ? `0 0 0.8vmin ${player.color}` : undefined,
                        }}
                      />
                      {isHostPlayer && (
                        <span className="rounded bg-amber-500/20 border border-amber-400/50 px-1 py-0.5 text-[9px] lg:text-[0.8vmin] font-black uppercase leading-none tracking-wider text-amber-300">
                          HOST
                        </span>
                      )}
                      <span
                        className={`max-w-[90px] lg:max-w-[11vmin] truncate text-xs lg:text-[1.15vmin] font-black tracking-wide ${
                          player.isBankrupt ? "line-through text-gray-500" : isPlaying ? "text-white" : "text-gray-200"
                        }`}
                      >
                        {player.name || `Player ${player.id}`}
                      </span>
                      <span className="font-mono text-[11px] lg:text-[1.05vmin] font-bold text-emerald-400">
                        ${player.money.toLocaleString()}
                      </span>
                    </button>
                  );
                })}
                {selectedPlayerId !== null && (
                  <button
                    type="button"
                    onClick={() => setSelectedPlayerId(null)}
                    className="rounded-lg border border-white/15 bg-white/5 px-2 py-1 text-[10px] lg:text-[0.9vmin] font-bold uppercase tracking-wider text-gray-300 hover:bg-white/15 hover:text-white cursor-pointer"
                  >
                    ✕ Clear
                  </button>
                )}
              </div>
            );
          })()}

        <div
          className="relative grid aspect-square w-[min(96vw,calc(100dvh-255px))] max-w-[96vmin] h-[min(96vw,calc(100dvh-255px))] max-h-[96vmin] lg:h-[88vmin] lg:w-[88vmin] shrink-0 rounded-2xl md:rounded-[2vmin] border-[0.3vmin] border-indigo-400/30 bg-[#0f0c16] p-[0.4vmin] shadow-[0_0_5vmin_rgba(139,92,246,0.15),inset_0_0_0_0.15vmin_rgba(255,255,255,0.06)]"
          style={{
            gridTemplateColumns: `${CORNER_FR}fr repeat(9, 1fr) ${CORNER_FR}fr`,
            gridTemplateRows: `${CORNER_FR}fr repeat(9, 1fr) ${CORNER_FR}fr`,
            gap: `${BOARD_GAP_VMIN}vmin`,
          }}
        >
          {/* BOARD TILES */}
          {BOARD_TILES.map((tile, i) => {
            const { gridRow, gridColumn, orientation } = getTilePosition(i);
            const isCorner = [0, 10, 20, 30].includes(i);
            const isProperty = PROPERTY_TYPES.has(tile.type);
            const isUtility = UTILITY_TYPES.has(tile.type);
            const owner = isProperty || isUtility ? getTileOwner(tile.id) : undefined;
            const playersHere = players.filter((p) => p.position === tile.id);
            const isOccupied = playersHere.length > 0;
            const occupantsKey = playersHere.map((p) => p.id).join("-");
            const tokenAnchor = getTokenAnchor(orientation, isCorner, tile.id);

            const ownerStripClass =
              orientation === "top"
                ? "absolute left-0 right-0 top-0 z-30 h-[0.55vmin]"
                : orientation === "left"
                  ? "absolute bottom-0 left-0 top-0 z-30 w-[0.55vmin]"
                  : orientation === "right"
                    ? "absolute bottom-0 right-0 top-0 z-30 w-[0.55vmin]"
                    : "absolute bottom-0 left-0 right-0 z-30 h-[0.55vmin]";

            const ownedBackground = owner ? getTransparentColor(owner.color, "25") : undefined;
            const ownedBorder = owner ? getTransparentColor(owner.color, "90") : undefined;
            const houses = propertyHouses[tile.id] || 0;
            const isHotel = houses >= 5;
            const isSelectedOwner = selectedPlayerId != null && owner?.id === selectedPlayerId;
            const isDimmedBySelection = selectedPlayerId != null && !isSelectedOwner;

            return (
              <div
                key={tile.id}
                onClick={() => handleTileClick(tile)}
                className={`relative flex cursor-pointer items-center justify-center rounded-[0.9vmin] transition-all duration-300 hover:z-30 hover:scale-[1.04] ${owner ? "" : "shadow-lg hover:shadow-[0_0_2vmin_rgba(255,255,255,0.35)]"
                  } ${isCorner
                    ? "border-[0.25vmin] border-indigo-400/60 bg-gradient-to-br from-[#1e143c] to-[#120b24]"
                    : "border border-[#34404d] bg-[#171e26]/80"
                  } ${isDimmedBySelection ? "opacity-30 saturate-50" : ""} ${isSelectedOwner ? "scale-[1.05]" : ""}`}
                style={{
                  gridRow,
                  gridColumn,
                  // Once a house/hotel badge is built, it deliberately pokes
                  // outside this tile's own box (like the flag does on the
                  // opposite edge). Without a raised z-index here, the NEXT
                  // tile in the grid (a DOM sibling) paints on top of that
                  // overflow regardless of the badge's own z-index, since
                  // z-index only resolves within the same stacking parent -
                  // that's what was cutting a line through the badge.
                  zIndex: houses > 0 || isSelectedOwner ? 25 : undefined,
                  ...(owner
                    ? {
                      backgroundColor: ownedBackground,
                      borderColor: isSelectedOwner ? "#ffffff" : ownedBorder,
                      boxShadow: isSelectedOwner
                        ? `0 0 0 0.25vmin #ffffff, 0 0 2.4vmin ${owner.color}, 0 0 1vmin ${owner.color}`
                        : `0 0 1.8vmin ${owner.color}99, 0 0 0.5vmin ${owner.color}, inset 0 0 0.8vmin ${owner.color}33`,
                    }
                    : {}),
                }}
              >
                {isSelectedOwner && (
                  <div className="pointer-events-none absolute inset-0 z-40 animate-pulse rounded-[0.9vmin] ring-[0.3vmin] ring-white" />
                )}

                {!isCorner && tile.countryCode && (
                  <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden rounded-[0.9vmin]">
                    <div className="absolute inset-0 flex scale-150 items-center justify-center opacity-25">
                      <Flag code={tile.countryCode} className="h-full w-full object-cover" />
                    </div>
                  </div>
                )}

                {owner && (
                  <div
                    className={ownerStripClass}
                    style={{ backgroundColor: owner.color, boxShadow: `0 0 0.8vmin ${owner.color}` }}
                  />
                )}

                {isOccupied && (
                  <div
                    className="pointer-events-none absolute z-50 flex items-center justify-center"
                    style={{
                      top: tokenAnchor.top,
                      left: tokenAnchor.left,
                      transform: "translate(-50%, -50%)",
                      width: isCorner ? "8.8vmin" : "6.6vmin",
                      maxHeight: isCorner ? "6.8vmin" : "5vmin",
                    }}
                  >
                    {(() => {
                      const count = playersHere.length;
                      // Token sizing: perfectly scaled so 1, 2, 3, 4, 5, or 6 tokens fit cleanly inside the tile box!
                      const tokenSizeVmin =
                        count === 1
                          ? 2.9
                          : count === 2
                            ? 2.35
                            : count <= 4
                              ? 2.05
                              : 1.8;
                      const sizeStr = `${tokenSizeVmin}vmin`;

                      // Grid arrangement for maximum symmetry and balance inside tile boundaries
                      const gridColsClass =
                        count === 1
                          ? "grid-cols-1"
                          : count === 2
                            ? "grid-cols-2 gap-[0.3vmin]"
                            : count <= 4
                              ? "grid-cols-2 gap-[0.25vmin]"
                              : "grid-cols-3 gap-[0.2vmin]";

                      return (
                        <div className={`grid items-center justify-items-center ${gridColsClass}`}>
                          {playersHere.map((player, idx) => {
                            const isEscaping = escapingIds.includes(player.id);
                            const colSpanClass =
                              count === 3 && idx === 2
                                ? "col-span-2 justify-self-center"
                                : count === 5 && idx === 4
                                  ? "col-span-3 justify-self-center"
                                  : "";

                            return (
                              <div
                                key={player.id}
                                className={`pointer-events-auto relative ${colSpanClass}`}
                                style={{
                                  height: sizeStr,
                                  width: sizeStr,
                                  zIndex: player.isCurrentPlayer ? 10 : idx,
                                  animation: player.inJail
                                    ? isEscaping
                                      ? "jailBreak 0.7s ease-out"
                                      : "jailRattle 1.8s ease-in-out infinite"
                                    : undefined,
                                }}
                              >
                                <div
                                  title={player.name || `Player ${player.id}`}
                                  className="relative flex h-full w-full items-center justify-center rounded-full transition-transform duration-300 hover:z-20 hover:scale-115"
                                  style={{
                                    background: `radial-gradient(circle at 30% 24%, ${player.color}ff, ${player.color}ee 42%, ${player.color} 68%, #00000066 100%)`,
                                    border: `0.09vmin solid ${player.color}`,
                                    boxShadow: player.isCurrentPlayer
                                      ? `0 0 1.6vmin ${player.color}cc, 0 0 0.5vmin ${player.color}, 0 0.5vmin 1vmin rgba(0,0,0,0.75), inset 0 0.2vmin 0.3vmin rgba(255,255,255,0.45), inset 0 -0.2vmin 0.3vmin rgba(0,0,0,0.35)`
                                      : `0 0 0.5vmin ${player.color}aa, 0 0.4vmin 0.8vmin rgba(0,0,0,0.65), inset 0 0.18vmin 0.25vmin rgba(255,255,255,0.35), inset 0 -0.2vmin 0.25vmin rgba(0,0,0,0.3)`,
                                    animation: player.isCurrentPlayer
                                      ? `tokenGlow 1.4s ease-in-out infinite ${(player.id % 4) * 0.15}s`
                                      : undefined,
                                  }}
                                >
                                  {/* Specular highlight */}
                                  <div
                                    className="pointer-events-none absolute left-[16%] top-[12%] h-[36%] w-[36%] rounded-full opacity-80"
                                    style={{
                                      background:
                                        "radial-gradient(circle, rgba(255,255,255,0.95), rgba(255,255,255,0) 70%)",
                                    }}
                                  />

                                  {/* Face with Eyes & Mouth scaled proportionally to token size */}
                                  <div className="absolute inset-0 flex flex-col items-center justify-center">
                                    {player.mood === "flat" ? (
                                      <>
                                        <div className="flex" style={{ gap: `${tokenSizeVmin * 0.12}vmin` }}>
                                          <div
                                            className="rounded-full bg-white/95"
                                            style={{
                                              height: `${tokenSizeVmin * 0.08}vmin`,
                                              width: `${tokenSizeVmin * 0.18}vmin`,
                                            }}
                                          />
                                          <div
                                            className="rounded-full bg-white/95"
                                            style={{
                                              height: `${tokenSizeVmin * 0.08}vmin`,
                                              width: `${tokenSizeVmin * 0.18}vmin`,
                                            }}
                                          />
                                        </div>
                                        <div
                                          className="rounded-full bg-white/85"
                                          style={{
                                            marginTop: `${tokenSizeVmin * 0.08}vmin`,
                                            height: `${tokenSizeVmin * 0.08}vmin`,
                                            width: `${tokenSizeVmin * 0.28}vmin`,
                                          }}
                                        />
                                      </>
                                    ) : (
                                      <>
                                        <div className="flex" style={{ gap: `${tokenSizeVmin * 0.14}vmin` }}>
                                          <div
                                            className="rounded-full bg-white/95"
                                            style={{
                                              height: `${tokenSizeVmin * 0.15}vmin`,
                                              width: `${tokenSizeVmin * 0.15}vmin`,
                                            }}
                                          />
                                          <div
                                            className="rounded-full bg-white/95"
                                            style={{
                                              height: `${tokenSizeVmin * 0.15}vmin`,
                                              width: `${tokenSizeVmin * 0.15}vmin`,
                                            }}
                                          />
                                        </div>
                                        <div
                                          className="rounded-b-full border-white/85 bg-transparent"
                                          style={{
                                            marginTop: `${tokenSizeVmin * 0.04}vmin`,
                                            height: `${tokenSizeVmin * 0.12}vmin`,
                                            width: `${tokenSizeVmin * 0.24}vmin`,
                                            borderBottomWidth: `${tokenSizeVmin * 0.04}vmin`,
                                            borderLeftWidth: `${tokenSizeVmin * 0.04}vmin`,
                                            borderRightWidth: `${tokenSizeVmin * 0.04}vmin`,
                                          }}
                                        />
                                      </>
                                    )}
                                  </div>
                                </div>

                                {/* Jail bars overlay */}
                                {player.inJail && !isEscaping && (
                                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-[0.1vmin] overflow-hidden rounded-full bg-black/15">
                                    <div className="h-[85%] w-[0.14vmin] rounded-full bg-white/85 shadow-[0_0_0.2vmin_rgba(0,0,0,0.6)]" />
                                    <div className="h-[85%] w-[0.14vmin] rounded-full bg-white/85 shadow-[0_0_0.2vmin_rgba(0,0,0,0.6)]" />
                                    <div className="h-[85%] w-[0.14vmin] rounded-full bg-white/85 shadow-[0_0_0.2vmin_rgba(0,0,0,0.6)]" />
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>
                )}

                {isCorner ? (
                  <div className="z-10 flex flex-col items-center justify-center gap-[0.3vmin]">
                    <span
                      className={`${tile.id === 20 ? "text-[3.2vmin]" : "text-[3.8vmin]"
                        } ${isOccupied ? "opacity-20 scale-80" : ""} drop-shadow-[0_0_1vmin_rgba(255,255,255,0.4)] transition-all`}
                    >
                      {tile.icon}
                    </span>
                    <div className="text-center text-[1.3vmin] font-black uppercase leading-tight tracking-wider text-white drop-shadow-md">
                      {tile.name}
                    </div>
                    {tile.id === 20 && restHouseMode === "pot" && (
                      <div
                        className={`mt-[0.3vmin] flex items-center gap-[0.35vmin] rounded-full border px-[0.9vmin] py-[0.2vmin] shadow-md transition-all ${restHousePot > 0
                            ? "border-emerald-400 bg-[#072518] shadow-[0_0_1.4vmin_rgba(16,185,129,0.65)] animate-pulse"
                            : "border-white/20 bg-white/10"
                          }`}
                      >
                        <span className="text-[1.1vmin] leading-none">💰</span>
                        <span
                          className={`text-[1.35vmin] font-black leading-none ${restHousePot > 0 ? "text-emerald-300" : "text-gray-300"
                            }`}
                        >
                          ${restHousePot.toLocaleString()}
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="relative z-40 flex h-full w-full items-center justify-center p-[0.6vmin]">
                    <div
                      className={`absolute left-1/2 top-1/2 flex items-center justify-start ${orientation === "top" ? "flex-col-reverse" : "flex-col"
                        }`}
                      style={{
                        width: `${CONTENT_BLOCK_WIDTH_VMIN}vmin`,
                        height: `${CONTENT_BLOCK_HEIGHT_VMIN}vmin`,
                        transform:
                          orientation === "left"
                            ? "translate(-50%, -50%) rotate(90deg)"
                            : orientation === "right"
                              ? "translate(-50%, -50%) rotate(-90deg)"
                              : "translate(-50%, -50%)",
                      }}
                    >
                      <div
                        className={`absolute left-1/2 z-40 flex -translate-x-1/2 items-center justify-center ${orientation === "top" ? "bottom-0 translate-y-1/2" : "top-0 -translate-y-1/2"
                          }`}
                      >
                        {tile.countryCode ? (
                          <div
                            className={`h-[3vmin] w-[4.6vmin] overflow-hidden rounded-[0.5vmin] border-[0.22vmin] shadow-lg transition-all duration-300 ${isOccupied ? "scale-110 border-white shadow-[0_0_1.4vmin_rgba(255,255,255,0.5)]" : "border-white/80"
                              }`}
                          >
                            <Flag code={tile.countryCode} className="h-full w-full object-cover" />
                          </div>
                        ) : (
                          <span className={`text-[3.4vmin] drop-shadow-xl transition-transform duration-300 ${isOccupied ? "scale-110" : ""}`}>
                            {tile.icon}
                          </span>
                        )}
                      </div>

                      <div className="h-[18%] w-full" />

                      <div className="flex-1" />

                      <div
                        key={`name-${tile.id}-${occupantsKey}`}
                        className="relative flex min-w-0 flex-col items-center justify-center overflow-visible text-center"
                        style={{ animation: isOccupied ? "nameDodge 0.7s ease-in-out" : "none" }}
                      >
                        <span
                          className={`relative z-[60] whitespace-nowrap font-bold uppercase leading-tight tracking-wide text-gray-100 ${isOccupied ? "rounded-[0.4vmin] bg-[#0f0c16]/90 px-[0.5vmin] py-[0.1vmin] shadow-md" : ""
                            }`}
                          style={{ fontSize: `${getNameFontSize(tile.name)}vmin` }}
                        >
                          {tile.name}
                        </span>
                      </div>

                      {!owner && tile.price ? (
                        <div
                          className={`m-[0.2vmin] flex h-[2.6vmin] w-[85%] max-w-[7vmin] items-center justify-center rounded-[0.35vmin] text-center font-black ${tile.price.includes("-")
                              ? "bg-red-500/80 text-white"
                              : "border border-[#526171] bg-[#293541] text-[#e7eef5]"
                            }`}
                        >
                          <span className="whitespace-nowrap text-[1.15vmin]">{tile.price}</span>
                        </div>
                      ) : owner ? (
                        <div
                          className={`m-[0.2vmin] flex h-[2.6vmin] w-[85%] max-w-[7vmin] items-center justify-center rounded-[0.3vmin] text-center font-black uppercase tracking-wide ${isProperty && houses > 0 ? "invisible" : ""
                            }`}
                          style={{
                            color: propertyMortgaged[tile.id] ? "#f59e0b" : owner.color,
                            backgroundColor: propertyMortgaged[tile.id] ? "rgba(245,158,11,0.25)" : `${owner.color}18`,
                            border: propertyMortgaged[tile.id] ? "1px solid rgba(245,158,11,0.6)" : undefined,
                          }}
                        >
                          <span className="whitespace-nowrap text-[0.8vmin]">
                            {propertyMortgaged[tile.id] ? "Mortgaged" : "Owned"}
                          </span>
                        </div>
                      ) : null}

                      {/* House/hotel indicator - mirrors how the flag pokes
                        half outside the tile's top edge, but sits on the
                        OPPOSITE edge (same side as price/Owned), half
                        outside the border and half inside. Only shown for
                        property-type tiles (utilities don't have houses)
                        once at least one house has been built. */}
                      {owner && isProperty && houses > 0 && (
                        <div
                          className={`absolute left-1/2 z-[70] flex -translate-x-1/2 items-center justify-center gap-[0.35vmin] rounded-[0.5vmin] border-[0.2vmin] px-[0.6vmin] shadow-lg ${orientation === "top" ? "top-0 -translate-y-1/2" : "bottom-0 translate-y-1/2"
                            }`}
                          style={{
                            height: "2.7vmin",
                            borderColor: "rgba(255,255,255,0.85)",
                            backgroundColor: owner.color,
                            boxShadow: `0 0 1vmin ${owner.color}aa, 0 0.3vmin 0.7vmin rgba(0,0,0,0.55)`,
                          }}
                        >
                          {isHotel ? (
                            <span className="text-[1.6vmin] leading-none drop-shadow-[0_0_0.3vmin_rgba(0,0,0,0.7)]">🏨</span>
                          ) : (
                            <>
                              <span className="text-[1.3vmin] leading-none drop-shadow-[0_0_0.3vmin_rgba(0,0,0,0.7)]">🏠</span>
                              <span className="text-[1.05vmin] font-black text-white drop-shadow-[0_0_0.3vmin_rgba(0,0,0,0.7)]">
                                x{houses}
                              </span>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {/* ================= CENTER CONSOLE ================= */}
          <div
            className="relative z-0 flex flex-col items-center justify-between overflow-y-auto rounded-[1.8vmin] border border-white/5 bg-[#0a0812] p-1.5 sm:p-[1.6vmin] text-center shadow-2xl"
            style={{ gridRow: "2 / 11", gridColumn: "2 / 11", margin: "1.3vmin" }}
          >
            {/* Top Bar: Fullscreen (left), Independent Centered Timer (exact console center), Connection (right) */}
            <div className="relative flex w-full items-center justify-between px-0.5 sm:px-[0.4vmin]">
              {/* Leftmost: Fullscreen + Sound toggle buttons */}
              <div className="z-10 flex shrink-0 items-center gap-1 md:gap-[0.5vmin]">
                <button
                  onClick={toggleFullscreen}
                  className="no-touch-target flex shrink-0 items-center justify-center gap-0.5 sm:gap-1 md:gap-[0.5vmin] rounded-full border border-white/20 bg-white/[0.08] h-5 w-5 sm:h-auto sm:w-auto p-0 sm:px-2 sm:py-1 md:px-[1.4vmin] md:py-[0.7vmin] text-[8px] sm:text-xs md:text-[1.35vmin] font-black text-white shadow-md transition-all hover:scale-[1.03] hover:border-white/40 hover:bg-white/[0.15] active:scale-95 cursor-pointer min-h-0"
                  title={isFullscreen ? "Exit Fullscreen" : "Enter Fullscreen"}
                >
                  <span className="text-[8px] sm:text-xs md:text-[1.4vmin]">{isFullscreen ? "⤢" : "⛶"}</span>
                  <span className="whitespace-nowrap tracking-wide hidden xs:inline">{isFullscreen ? "Exit" : "Fullscreen"}</span>
                </button>
                <button
                  type="button"
                  onClick={toggleSound}
                  className={`no-touch-target flex shrink-0 items-center justify-center rounded-full border h-5 w-5 sm:h-auto sm:w-auto p-0 sm:px-2 sm:py-1 md:px-[1.1vmin] md:py-[0.7vmin] text-[9px] sm:text-xs md:text-[1.35vmin] font-black shadow-md transition-all hover:scale-[1.03] active:scale-95 cursor-pointer min-h-0 ${
                    soundEnabled
                      ? "border-purple-400/40 bg-purple-500/15 text-white hover:border-purple-300/70"
                      : "border-white/15 bg-white/[0.05] text-gray-500 hover:border-white/30"
                  }`}
                  title={soundEnabled ? "Mute sound effects" : "Enable sound effects"}
                  aria-label={soundEnabled ? "Mute sound effects" : "Enable sound effects"}
                >
                  <span>{soundEnabled ? "🔊" : "🔇"}</span>
                </button>
              </div>

              {/* Center: Turn Timer - in an independent absolute layout container centered to the console */}
              <div
                className="absolute inset-x-0 top-0 bottom-0 flex items-center justify-center pointer-events-none select-none"
                title={
                  !isGameStarted
                    ? "Turn Timer: 120s per turn"
                    : `${turnTimeLeft}s remaining for ${currentPlayer?.name?.trim() || `Player ${currentPlayer?.id || 1}`}'s turn`
                }
              >
                <span
                  className={`pointer-events-auto font-mono text-[9px] sm:text-xs md:text-[2.7vmin] font-black tracking-wider tabular-nums transition-all ${isGameStarted && turnTimeLeft !== null && turnTimeLeft <= 10
                      ? "text-red-400 drop-shadow-[0_0_1.8vmin_rgba(239,68,68,0.85)] animate-pulse scale-105"
                      : isGameStarted && turnTimeLeft !== null && turnTimeLeft <= 30
                        ? "text-amber-400 drop-shadow-[0_0_1.5vmin_rgba(251,191,36,0.7)]"
                        : "text-yellow-400 drop-shadow-[0_0_1.4vmin_rgba(250,204,21,0.6)]"
                    }`}
                >
                  {/* A null deadline means the server has not armed a clock yet
                      (pre-game). Show a dash rather than a number: any figure we
                      invented here would be a countdown the server never agreed
                      to. */}
                  {turnTimeLeft === null ? "--:--" : formatTurnTime(turnTimeLeft)}
                </span>
              </div>

              {/* Rightmost: LIVE connection indicator */}
              <div className="z-10 flex shrink-0 items-center gap-0.5 sm:gap-1 md:gap-[0.7vmin] rounded-full border border-white/20 bg-white/[0.08] px-1 py-0.5 sm:px-1.5 md:px-[1.6vmin] md:py-[0.7vmin] shadow-md max-w-[28%] sm:max-w-none">
                <div
                  className={`h-1 w-1 sm:h-1.5 sm:w-1.5 md:h-[1vmin] md:w-[1vmin] shrink-0 rounded-full ${isConnected
                      ? "animate-pulse bg-emerald-400 shadow-[0_0_0.8vmin_rgba(52,211,153,0.9)]"
                      : "bg-red-500 shadow-[0_0_0.8vmin_rgba(239,68,68,0.9)]"
                    }`}
                />
                <span className="truncate text-[7px] min-[380px]:text-[7.5px] sm:text-xs md:text-[1.35vmin] font-extrabold tracking-wide text-white">
                  <span className="sm:hidden">{isConnected ? "Live" : "Offline"}</span>
                  <span className="hidden sm:inline">{connectionLabel}</span>
                </span>
              </div>
            </div>

            {/* Turn Phase Indicator - smaller and compact on mobile (320-414px) */}
            {(() => {
              const turnControls = computeTurnControls({
                isMyTurn,
                gamePhase,
                isRolling,
                isMoving,
                currentPlayerName: currentPlayer?.name,
                currentPlayerId: currentPlayer?.id,
                hasWinner: Boolean(winner),
                hasExtraTurn,
                consecutiveDoubles,
                hasRolledThisTurn: roomId ? hasRolledThisTurn : undefined,
                hasPendingDecision: Boolean(activeModal || (showPrivateCardPopup && privateCardModal) || pendingCardDraw || pendingMoveAck || activeAuction || pendingRentDebt),
              });
              return (
                <>
                  <div className="mt-0.5 mb-0.5 md:my-[0.3vmin]">
                    <div
                      className={`mx-auto w-fit rounded-full border px-1.5 py-0.5 sm:px-2 sm:py-0.5 md:px-[1.8vmin] md:py-[0.4vmin] text-[6.5px] min-[380px]:text-[7.5px] sm:text-[9px] md:text-[1.1vmin] font-black uppercase tracking-wider md:tracking-widest ${
                        !isMyTurn
                          ? "border-white/10 bg-white/5 text-gray-400"
                          : gamePhase === "YOUR TURN"
                            ? "border-indigo-500/40 bg-indigo-500/10 text-indigo-300"
                            : gamePhase === "MOVING..." || gamePhase === "ROLLING..."
                              ? "border-yellow-500/40 bg-yellow-500/10 text-yellow-400"
                              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                      }`}
                    >
                      {turnControls.badgeText}
                    </div>
                  </div>

                  {/* 3D Dice - back to its original size */}
                  <div className="-mt-1 mb-1 md:-mt-2 md:mb-2 flex justify-center">
                    <DiceScene dice={dice} rollTrigger={rollTrigger} onSettled={handleDiceSettled} />
                  </div>

                  {/* Action Log - money amounts highlighted: +$ gains green, -$ losses red */}
                  <div className="flex h-11 sm:h-14 md:h-[8.5vmin] w-full max-w-[42vmin] flex-col items-center justify-start overflow-hidden rounded-[1vmin] border border-white/5 bg-black/40 px-2 sm:px-3 md:px-[1.5vmin] pb-[0.3vmin] pt-[0.3vmin] text-center md:-translate-y-[3.5vmin]">
                    <div className="w-full overflow-hidden">
                      {actionLog.slice(0, 3).map((msg, i) => (
                        <p key={i} className={`w-full overflow-hidden text-[10px] sm:text-xs md:text-[1.55vmin] leading-snug truncate ${i === 0 ? "text-gray-100" : "text-gray-500"}`}>
                          {renderLogMessage(msg)}
                        </p>
                      ))}
                    </div>
                  </div>

                  {pendingRentDebt && isMyTurn && (
                    <div className="mb-1 flex w-full max-w-[44vmin] flex-col gap-1 rounded-xl border border-amber-400/50 bg-amber-950/60 p-2 text-center md:-translate-y-[3.5vmin]">
                      <span className="text-[10px] sm:text-xs md:text-[1.15vmin] font-black uppercase tracking-wider text-amber-200">
                        Owe ${pendingRentDebt.owed} rent to {pendingRentDebt.ownerName}
                      </span>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => handlePayPendingRent(false)}
                          className="flex-1 rounded-lg bg-emerald-600 px-2 py-1 text-[10px] sm:text-xs md:text-[1.15vmin] font-black uppercase text-white hover:bg-emerald-500 cursor-pointer"
                        >
                          Pay ${pendingRentDebt.owed}
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePayPendingRent(true)}
                          className="flex-1 rounded-lg bg-red-600/80 px-2 py-1 text-[10px] sm:text-xs md:text-[1.15vmin] font-black uppercase text-white hover:bg-red-500 cursor-pointer"
                        >
                          Bankrupt
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex w-full max-w-[44vmin] gap-1 sm:gap-1.5 md:gap-[1.2vmin] md:-translate-y-[3.5vmin]">
                    {turnControls.showRollButton ? (
                      <>
                        {currentPlayer?.inJail && (
                          <>
                            {(currentPlayer.jailCards ?? 0) > 0 && (
                              <button
                                onClick={useJailCard}
                                className="no-touch-target flex-1 flex items-center justify-center min-h-[30px] sm:min-h-[36px] md:min-h-0 rounded-md sm:rounded-lg md:rounded-[1.1vmin] border border-white/20 bg-gradient-to-r from-emerald-600 to-teal-600 py-1 sm:py-2 md:py-[1.6vmin] px-1 sm:px-2 md:px-2 text-[10px] sm:text-xs md:text-[1.6vmin] font-black uppercase text-white shadow-lg transition hover:scale-[1.03] active:scale-95 cursor-pointer"
                              >
                                🃏 Use Card
                              </button>
                            )}
                            <button
                              onClick={payBail}
                              disabled={(currentPlayer.money ?? 0) < 100}
                              className="no-touch-target flex-1 flex items-center justify-center min-h-[30px] sm:min-h-[36px] md:min-h-0 rounded-md sm:rounded-lg md:rounded-[1.1vmin] border border-white/20 bg-gradient-to-r from-amber-600 to-orange-600 py-1 sm:py-2 md:py-[1.6vmin] px-1 sm:px-2 md:px-2 text-[10px] sm:text-xs md:text-[1.6vmin] font-black uppercase text-white shadow-lg transition hover:scale-[1.03] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                            >
                              🔓 Pay $100
                            </button>
                          </>
                        )}

                        <button
                          onClick={rollDice}
                          disabled={!turnControls.canRoll}
                          className="no-touch-target flex-1 flex items-center justify-center min-h-[30px] sm:min-h-[36px] md:min-h-0 rounded-md sm:rounded-lg md:rounded-[1.1vmin] border border-white/20 bg-gradient-to-r from-indigo-600 to-purple-600 py-1 sm:py-2 md:py-[1.6vmin] px-1.5 sm:px-2 md:px-2 text-[11px] sm:text-xs md:text-[1.6vmin] font-black uppercase text-white shadow-lg transition hover:scale-[1.03] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                        >
                          {isRolling ? "Rolling..." : currentPlayer?.inJail ? "🎲 Roll 2x" : "🎲 Roll"}
                        </button>

                        {!currentPlayer?.inJail && enableMovementCards && (
                          <button
                            onClick={openSkillCard}
                            disabled={!hasSkillCard || isRolling || isMoving}
                            className="no-touch-target relative flex-1 flex items-center justify-center min-h-[30px] sm:min-h-[36px] md:min-h-0 rounded-md sm:rounded-lg md:rounded-[1.1vmin] border border-white/20 bg-gradient-to-r from-emerald-600 to-teal-600 py-1 sm:py-2 md:py-[1.6vmin] px-1.5 sm:px-2 md:px-2 text-[11px] sm:text-xs md:text-[1.6vmin] font-black uppercase text-white shadow-lg transition hover:scale-[1.03] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                          >
                            {hasSkillCard ? "🃏 Card" : "Exhausted"}
                          </button>
                        )}
                      </>
                    ) : turnControls.showEndTurnButton ? (
                      <button
                        onClick={endTurn}
                        disabled={!turnControls.canEndTurn}
                        className="no-touch-target flex-1 flex items-center justify-center min-h-[30px] sm:min-h-[36px] md:min-h-0 rounded-md sm:rounded-lg md:rounded-[1.1vmin] border border-white/15 bg-white/10 py-1 sm:py-2 md:py-[1.6vmin] px-1.5 sm:px-2 md:px-2 text-[11px] sm:text-xs md:text-[1.6vmin] font-black uppercase text-gray-300 transition hover:bg-white/20 active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 cursor-pointer"
                      >
                        End Turn
                      </button>
                    ) : (
                      <button
                        disabled
                        className="no-touch-target flex-1 flex items-center justify-center min-h-[30px] sm:min-h-[36px] md:min-h-0 rounded-md sm:rounded-lg md:rounded-[1.1vmin] border border-white/10 bg-white/5 py-1 sm:py-2 md:py-[1.6vmin] px-1.5 sm:px-2 md:px-2 text-[11px] sm:text-xs md:text-[1.6vmin] font-black uppercase text-gray-400 cursor-not-allowed opacity-60"
                      >
                        {turnControls.waitingText}
                      </button>
                    )}
                  </div>
                </>
              );
            })()}
          </div>

          {/* ================= PROPERTY MODAL ================= */}
          {activeModal && (
            <div
              className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-2 sm:p-3 md:p-[4vmin] backdrop-blur-md overflow-y-auto"
              // With Auction ON and an unowned ownable tile, the player must
              // choose Buy or Auction — clicking the backdrop must NOT dismiss.
              onClick={
                mandatoryPropertyDecision
                  ? undefined
                  : () => {
                      setActiveModal(null);
                      setPrivateCardModal(null);
                    }
              }
            >
              <div className="relative w-full max-w-[360px] md:w-[42vmin] max-h-[92dvh] my-auto flex flex-col pt-5" onClick={(e) => e.stopPropagation()}>
                {/* Flag / icon badge - centered on the card's top edge, half
                  poking out above the header, half sitting inside it. */}
                <div className="absolute left-1/2 top-5 z-20 -translate-x-1/2 -translate-y-1/2 pointer-events-none">
                  {activeModal.countryCode ? (
                    <div className="h-8 w-12 sm:h-[5vmin] sm:w-[7.6vmin] overflow-hidden rounded-[0.8vmin] border-2 border-white shadow-[0_0.4vmin_1vmin_rgba(0,0,0,0.6)]">
                      <Flag code={activeModal.countryCode} className="h-full w-full object-cover" />
                    </div>
                  ) : (
                    <div className="flex h-10 w-10 sm:h-[5.4vmin] sm:w-[5.4vmin] items-center justify-center rounded-full border-2 border-white bg-[#1c1730] text-xl sm:text-[2.6vmin] shadow-[0_0.4vmin_1vmin_rgba(0,0,0,0.6)]">
                      {activeModal.icon}
                    </div>
                  )}
                </div>

                <div
                  className="flex flex-col overflow-hidden rounded-2xl md:rounded-[1.8vmin] border bg-[#161224] shadow-2xl max-h-[calc(92dvh-20px)]"
                  style={{
                    borderColor: getTileOwner(activeModal.id)
                      ? `${getTileOwner(activeModal.id)!.color}66`
                      : "rgba(255,255,255,0.08)",
                  }}
                >
                  <div className="shrink-0 bg-gradient-to-r from-indigo-900/80 to-purple-900/60 px-4 pb-3 pt-7 md:px-[2.5vmin] md:pb-[1.8vmin] md:pt-[3.2vmin] text-center">
                    <h2 className="text-lg md:text-[2.6vmin] font-black uppercase tracking-wider text-white">
                      {activeModal.name}
                    </h2>
                    {getTileOwner(activeModal.id) && (
                      <div
                        className="mt-1 md:mt-[0.6vmin] text-xs md:text-[1.1vmin] font-bold uppercase tracking-widest"
                        style={{ color: getTileOwner(activeModal.id)!.color }}
                      >
                        {activeModalPermissions.isOwnedByMe
                          ? "Your Property"
                          : `${getTileOwner(activeModal.id)!.name}'s Property`}
                      </div>
                    )}
                    {privateCardModal &&
                      privateCardModal.hasUnownedPropertyDecision &&
                      privateCardModal.destinationTileId === activeModal.id &&
                      (!roomId || privateCardModal.playerId === myPlayerId) && (
                        <div className="mt-2 rounded-lg border border-amber-400/35 bg-amber-950/50 px-2.5 py-1.5 text-center">
                          <div className="text-[10px] md:text-[1vmin] font-black uppercase tracking-widest text-amber-300">
                            {privateCardModal.kind === "treasure" ? "🎁" : "❓"} {privateCardModal.title} (Roll {privateCardModal.roll})
                          </div>
                          <div className="mt-0.5 text-xs md:text-[1.15vmin] font-semibold text-amber-100">
                            {privateCardModal.description}
                          </div>
                        </div>
                      )}
                  </div>

                  <div className="p-3.5 sm:p-4 md:p-[2.5vmin] overflow-y-auto">
                    {PROPERTY_TYPES.has(activeModal.type) &&
                      activeModal.rents &&
                      (() => {
                        const owner = getTileOwner(activeModal.id);
                        // No owner → nothing is "current" yet, so every row stays
                        // plain white. Owned → whichever tier (0 = base rent,
                        // 1-4 = houses, 5 = hotel) matches the actual house count
                        // lights up green; everything else stays white/gray.
                        const activeTier = owner ? Math.min(propertyHouses[activeModal.id] || 0, 5) : -1;
                        const rows = [
                          { label: "with rent", value: activeModal.rents[0] },
                          { label: "with one house", value: activeModal.rents[1] },
                          { label: "with two houses", value: activeModal.rents[2] },
                          { label: "with three houses", value: activeModal.rents[3] },
                          { label: "with four houses", value: activeModal.rents[4] },
                          { label: "with a hotel", value: activeModal.rents[5] },
                        ];

                        return (
                          <div className="mb-3 md:mb-[2vmin] space-y-1 md:space-y-[0.7vmin] text-xs md:text-[1.35vmin]">
                            {rows.map((row, idx) => {
                              const isActive = idx === activeTier;
                              return (
                                <div
                                  key={row.label}
                                  className={`flex justify-between ${isActive ? "text-emerald-400" : "text-gray-400"}`}
                                >
                                  <span>{row.label}</span>
                                  <span className={`font-black ${isActive ? "text-emerald-400" : "font-bold text-white"}`}>
                                    ${row.value}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        );
                      })()}

                    {/* Utility-style tiles (airports / electricity / internet): rent
                    scales with how many of that same type the owner holds,
                    not with houses - shown here as a simple tier list. */}
                    {UTILITY_TYPES.has(activeModal.type) && UTILITY_RENT_TABLE[activeModal.type] && (
                      <div className="mb-3 md:mb-[2vmin] space-y-1 md:space-y-[0.7vmin] text-xs md:text-[1.35vmin]">
                        {UTILITY_RENT_TABLE[activeModal.type].map((amount, idx) => (
                          <div key={idx} className="flex justify-between text-gray-400">
                            <span>if owner holds {idx + 1}</span>
                            <span className="font-bold text-white">${amount}</span>
                          </div>
                        ))}
                        {getTileOwner(activeModal.id) && (
                          <div className="flex justify-between border-t border-white/10 pt-1.5 md:pt-[0.7vmin] text-emerald-400">
                            <span>currently owns</span>
                            <span className="font-black">
                              {getUtilityOwnerCount(activeModal.type, getTileOwner(activeModal.id)!.id)} of this type
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between border-t border-white/10 pt-2.5 md:pt-[1.5vmin] text-xs md:text-[1.4vmin]">
                      <div className="text-center">
                        <div className="text-gray-500">Price</div>
                        <div className="font-black text-white">{activeModal.price}</div>
                      </div>
                      {PROPERTY_TYPES.has(activeModal.type) && (
                        <>
                          <div className="text-center">
                            <div className="text-gray-500">🏠</div>
                            <div className="font-black text-white">${activeModal.houseCost ?? 100}</div>
                          </div>
                          <div className="text-center">
                            <div className="text-gray-500">🏨</div>
                            <div className="font-black text-white">${activeModal.hotelCost ?? 100}</div>
                          </div>
                        </>
                      )}
                    </div>

                    {activeModalPermissions.canManageOwnedProperty &&
                      (() => {
                        const isUpgradable = PROPERTY_TYPES.has(activeModal.type);
                        const currentHouses = propertyHouses[activeModal.id] || 0;
                        const isMortgaged = !!propertyMortgaged[activeModal.id];
                        const basePrice = Math.abs(parsePrice(activeModal.price) || 0);
                        const mortgageVal = Math.floor(basePrice / 2);
                        const unmortgageCost = Math.round(mortgageVal * 1.1);

                        const sellRefund = Math.floor(basePrice / 2);
                        const maxedOut = currentHouses >= 5;
                        const upgradeCost = currentHouses === 4 ? activeModal.hotelCost ?? 200 : activeModal.houseCost ?? 100;
                        // Display estimate only; the server determines the actual refund.
                        const degradeCost = currentHouses === 5 ? activeModal.hotelCost ?? 200 : activeModal.houseCost ?? 100;
                        const degradeRefund = Math.floor(degradeCost / 2);
                        const canDegrade = currentHouses > 0;

                        const groupTiles = BOARD_TILES.filter((t) => t.type === activeModal.type);
                        const hasMonopoly = groupTiles.every((t) => propertyOwnership[t.id] === actingModalPlayer?.id);
                        const hasUneven = groupTiles.some((t) => t.id !== activeModal.id && (propertyHouses[t.id] || 0) < currentHouses);
                        const hasUnevenSell = groupTiles.some((t) => t.id !== activeModal.id && (propertyHouses[t.id] || 0) > currentHouses);
                        const groupHasHouses = isUpgradable && groupTiles.some((t) => (propertyHouses[t.id] || 0) > 0);
                        const groupHasMortgage = groupTiles.some((t) => propertyMortgaged[t.id]);
                        const cantAffordUpgrade = (actingModalPlayer?.money ?? 0) < upgradeCost;
                        const cantAffordUnmortgage = (actingModalPlayer?.money ?? 0) < unmortgageCost;

                        return (
                          <div className="mt-3 md:mt-[2vmin] space-y-2 md:space-y-[1vmin]">
                            {isMortgaged && (
                              <div className="rounded-lg border border-amber-500/50 bg-amber-950/60 p-2 text-center text-xs md:text-[1.15vmin] font-bold uppercase tracking-wider text-amber-200">
                                ⚠️ Property Mortgaged (No Rent Collected)
                              </div>
                            )}
                            <div
                              className={`grid gap-2 md:gap-[1.2vmin] ${isUpgradable ? "grid-cols-3" : "grid-cols-2"}`}
                            >
                              {enableMortgage && (
                                isMortgaged ? (
                                  <button
                                    onClick={() => unmortgageProperty(activeModal.id)}
                                    disabled={cantAffordUnmortgage}
                                    className="flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-amber-500 bg-amber-950/60 py-2.5 px-1.5 md:py-[1.2vmin] text-[11px] sm:text-xs md:text-[1.1vmin] font-black uppercase text-amber-100 shadow-[inset_0_0_1.4vmin_rgba(245,158,11,0.55),0_0_0.8vmin_rgba(245,158,11,0.35)] transition-all duration-200 hover:scale-[1.03] hover:border-amber-400 hover:bg-amber-600/70 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:scale-100 cursor-pointer"
                                  >
                                    {cantAffordUnmortgage ? "Can't Afford" : `Unmortgage (-$${unmortgageCost})`}
                                  </button>
                                ) : (
                                  <button
                                    onClick={() => mortgageProperty(activeModal.id)}
                                    disabled={groupHasHouses}
                                    className="flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-amber-500 bg-amber-950/60 py-2.5 px-1.5 md:py-[1.2vmin] text-[11px] sm:text-xs md:text-[1.1vmin] font-black uppercase text-amber-100 shadow-[inset_0_0_1.4vmin_rgba(245,158,11,0.55),0_0_0.8vmin_rgba(245,158,11,0.35)] transition-all duration-200 hover:scale-[1.03] hover:border-amber-400 hover:bg-amber-600/70 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:scale-100 cursor-pointer"
                                  >
                                    {groupHasHouses ? "Clear Houses 1st" : `Mortgage (+$${mortgageVal})`}
                                  </button>
                                )
                              )}
                              {isUpgradable && (
                                <>
                                  <button
                                    onClick={() => upgradeHouse(activeModal.id)}
                                    disabled={isMortgaged || groupHasMortgage || maxedOut || !hasMonopoly || hasUneven || cantAffordUpgrade}
                                    className="flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-green-500 bg-green-950/60 py-2.5 px-1.5 md:py-[1.2vmin] text-[11px] sm:text-xs md:text-[1.1vmin] font-black uppercase text-green-100 shadow-[inset_0_0_1.4vmin_rgba(34,197,94,0.55),0_0_0.8vmin_rgba(34,197,94,0.35)] transition-all duration-200 hover:scale-[1.03] hover:border-green-400 hover:bg-green-600/70 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:scale-100 cursor-pointer"
                                  >
                                    {isMortgaged ? "Mortgaged" : groupHasMortgage ? "Group Mortgaged" : maxedOut ? "Maxed" : !hasMonopoly ? "Need Full Color" : hasUneven ? "Build Evenly" : cantAffordUpgrade ? "Can't Afford" : `Upgrade (-$${upgradeCost})`}
                                  </button>
                                  <button
                                    onClick={() => downgradeHouse(activeModal.id)}
                                    disabled={!canDegrade || hasUnevenSell}
                                    className="flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-orange-500 bg-orange-950/60 py-2.5 px-1.5 md:py-[1.2vmin] text-[11px] sm:text-xs md:text-[1.1vmin] font-black uppercase text-orange-100 shadow-[inset_0_0_1.4vmin_rgba(249,115,22,0.55),0_0_0.8vmin_rgba(249,115,22,0.35)] transition-all duration-200 hover:scale-[1.03] hover:border-orange-400 hover:bg-orange-600/70 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:scale-100 cursor-pointer"
                                  >
                                    {!canDegrade ? "None Built" : hasUnevenSell ? "Sell Evenly" : `Degrade (+$${degradeRefund})`}
                                  </button>
                                </>
                              )}
                              {enableMortgage && (
                                <button
                                  onClick={() => sellPropertyEntirely(activeModal.id)}
                                  disabled={isMortgaged || groupHasHouses}
                                  className="flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-red-500 bg-red-950/60 py-2.5 px-1.5 md:py-[1.2vmin] text-[11px] sm:text-xs md:text-[1.1vmin] font-black uppercase text-red-100 shadow-[inset_0_0_1.4vmin_rgba(239,68,68,0.55),0_0_0.8vmin_rgba(239,68,68,0.35)] transition-all duration-200 hover:scale-[1.03] hover:border-red-400 hover:bg-red-600/70 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:scale-100 cursor-pointer"
                                >
                                  {isMortgaged ? "Mortgaged" : groupHasHouses ? "Sell Houses 1st" : `Sell (+$${sellRefund})`}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })()}

                    {activeModalPermissions.canDecideUnowned && (
                      <div className="mt-3 md:mt-[2vmin] flex gap-2 md:gap-[1vmin]">
                        <button
                          onClick={() => buyProperty(activeModal)}
                          disabled={!activeModalPermissions.canBuy}
                          className="flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-green-500 bg-green-950/60 py-2.5 px-2 md:py-[1.4vmin] text-xs sm:text-sm md:text-[1.3vmin] font-black uppercase text-green-100 shadow-[inset_0_0_1.4vmin_rgba(34,197,94,0.55),0_0_0.8vmin_rgba(34,197,94,0.35)] transition-all duration-200 hover:scale-[1.03] hover:border-green-400 hover:bg-green-600/70 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:scale-100 cursor-pointer"
                        >
                          Buy for {activeModal.price}
                        </button>
                        {activeModalPermissions.canAuction && (
                          <button
                            onClick={() => {
                              const tileToAuction = activeModal;
                              setActiveModal(null);
                              setPrivateCardModal(null);
                              startAuction(tileToAuction);
                            }}
                            className="flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-amber-500 bg-amber-950/60 py-2.5 px-2 md:py-[1.4vmin] text-xs sm:text-sm md:text-[1.3vmin] font-black uppercase text-amber-100 shadow-[inset_0_0_1.4vmin_rgba(245,158,11,0.55),0_0_0.8vmin_rgba(245,158,11,0.35)] transition-all duration-200 hover:scale-[1.03] hover:border-amber-400 hover:bg-amber-600/70 hover:text-white active:scale-95 cursor-pointer"
                          >
                            🔨 Pass & Auction
                          </button>
                        )}
                      </div>
                    )}

                    {/* With Auction ON row is a forced choice, so make the
                        absent ✕ read as intentional, not broken. */}
                    {mandatoryPropertyDecision && (
                      <p className="mt-2 md:mt-[1.2vmin] text-center text-xs md:text-[1.05vmin] font-semibold uppercase tracking-wider text-amber-200/80">
                        🔨 Buy or send to auction — no skipping
                      </p>
                    )}
                  </div>
                </div>

                {/* Forced-choice modal: no ✕ — Buy or Auction are the only exits. */}
                {!mandatoryPropertyDecision && (
                  <button
                    onClick={() => {
                      setActiveModal(null);
                      setPrivateCardModal(null);
                    }}
                    aria-label="Close modal"
                    className="absolute right-1 top-6 z-30 flex h-10 w-10 md:h-8 md:w-8 items-center justify-center rounded-full bg-black/50 text-base md:text-[2vmin] text-white/70 hover:bg-black/75 hover:text-white cursor-pointer"
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ================= PRIVATE DRAWN CARD MODAL (DRAWING PLAYER ONLY) ================= */}
          {showPrivateCardPopup &&
            privateCardModal &&
            (!roomId || privateCardModal.playerId === myPlayerId) && (
              <div
                className="fixed inset-0 z-[105] flex items-center justify-center bg-black/75 p-3 md:p-[4vmin] backdrop-blur-md"
                onClick={() => {
                  setShowPrivateCardPopup(false);
                  setPrivateCardModal(null);
                }}
              >
                <div
                  className="w-full max-w-[380px] md:w-[46vmin] rounded-2xl md:rounded-[1.8vmin] border border-amber-400/35 bg-[#161224] p-5 md:p-[3vmin] shadow-2xl text-center"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="mb-2 text-3xl md:text-[4vmin]">
                    {privateCardModal.kind === "treasure" ? "🎁" : "❓"}
                  </div>
                  <div className="text-[11px] md:text-[1.1vmin] font-black uppercase tracking-widest text-amber-300/80">
                    Private Card • Roll {privateCardModal.roll}
                  </div>
                  <h3 className="mt-1 text-lg md:text-[2.4vmin] font-black uppercase tracking-wider text-white">
                    {privateCardModal.title}
                  </h3>
                  <p className="mt-3 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-3 text-sm md:text-[1.45vmin] font-semibold text-gray-100">
                    {privateCardModal.description}
                  </p>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-2 text-xs md:text-[1.2vmin] font-bold">
                    {privateCardModal.moneyDelta > 0 && (
                      <span className="rounded-lg border border-emerald-500/40 bg-emerald-950/60 px-2.5 py-1 text-emerald-300">
                        +${privateCardModal.moneyDelta}
                      </span>
                    )}
                    {privateCardModal.moneyDelta < 0 && (
                      <span className="rounded-lg border border-red-500/40 bg-red-950/60 px-2.5 py-1 text-red-300">
                        -${Math.abs(privateCardModal.moneyDelta)}
                      </span>
                    )}
                    {privateCardModal.grantSkillCard && (
                      <span className="rounded-lg border border-indigo-400/40 bg-indigo-950/60 px-2.5 py-1 text-indigo-200">
                        🃏 +1 Movement Card
                      </span>
                    )}
                    {privateCardModal.grantJailCard && (
                      <span className="rounded-lg border border-amber-400/40 bg-amber-950/60 px-2.5 py-1 text-amber-200">
                        🔓 Get Out of Jail Free
                      </span>
                    )}
                    {privateCardModal.passedGo && privateCardModal.salary > 0 && (
                      <span className="rounded-lg border border-emerald-500/40 bg-emerald-950/60 px-2.5 py-1 text-emerald-300">
                        🏁 Passed START +${privateCardModal.salary}
                      </span>
                    )}
                  </div>
                  <button
                    onClick={() => {
                      setShowPrivateCardPopup(false);
                      setPrivateCardModal(null);
                    }}
                    className="mt-4 w-full flex items-center justify-center min-h-[44px] rounded-xl border border-indigo-400/50 bg-indigo-600/80 py-2.5 text-xs sm:text-sm md:text-[1.3vmin] font-black uppercase tracking-wider text-white transition hover:bg-indigo-500 active:scale-95 cursor-pointer"
                  >
                    Continue
                  </button>
                </div>
              </div>
            )}

          {/* ================= SPECIAL RULE MODALS ================= */}
          {specialModal && (
            <div
              className="fixed inset-0 z-[110] flex items-center justify-center bg-black/75 p-2 sm:p-3 md:p-[4vmin] backdrop-blur-md overflow-y-auto"
              onClick={() => setSpecialModal(null)}
            >
              <div
                className="w-full max-w-[380px] md:w-[48vmin] max-h-[92dvh] overflow-y-auto rounded-2xl md:rounded-[1.8vmin] border border-white/10 bg-[#111018] p-4 sm:p-5 md:p-[3vmin] shadow-2xl my-auto"
                onClick={(e) => e.stopPropagation()}
              >
                {specialModal === "treasure" && (
                  <>
                    <div className="mb-2 md:mb-[1.5vmin] text-center text-3xl md:text-[3.5vmin]">🎁</div>
                    <h3 className="mb-2 md:mb-[1.5vmin] text-center text-lg md:text-[2.4vmin] font-black uppercase tracking-widest text-yellow-300">
                      Treasure Chest
                    </h3>
                    <div className="space-y-2 md:space-y-[1vmin] text-xs sm:text-sm md:text-[1.35vmin] text-gray-300">
                      <p className="font-bold text-white">Roll outcome:</p>
                      <p>• <span className="text-emerald-400 font-bold">1–2</span> → Collect $100 from bank</p>
                      <p>• <span className="text-emerald-400 font-bold">3–4</span> → Collect $200 + free Movement Card</p>
                      <p>• <span className="text-yellow-400 font-bold">5</span> → Advance to nearest Airport</p>
                      <p>• <span className="text-red-400 font-bold">6</span> → Pay $150 luxury tax</p>
                    </div>
                  </>
                )}

                {specialModal === "surprise" && (
                  <>
                    <div className="mb-2 md:mb-[1.5vmin] text-center text-3xl md:text-[3.5vmin]">❓</div>
                    <h3 className="mb-2 md:mb-[1.5vmin] text-center text-lg md:text-[2.4vmin] font-black uppercase tracking-widest text-purple-300">
                      Surprise Card
                    </h3>
                    <div className="space-y-2 md:space-y-[1vmin] text-xs sm:text-sm md:text-[1.35vmin] text-gray-300">
                      <p className="font-bold text-white">Roll outcome:</p>
                      <p>• <span className="text-red-400 font-bold">1–2</span> → Go directly to JAIL</p>
                      <p>• <span className="text-yellow-400 font-bold">3–4</span> → Jump forward 8 spaces</p>
                      <p>• <span className="text-emerald-400 font-bold">5</span> → Receive $250 dividend</p>
                      <p>• <span className="text-blue-400 font-bold">6</span> → Swap position with any player</p>
                    </div>
                  </>
                )}

                {specialModal === "tax" && (
                  <>
                    <div className="mb-2 md:mb-[1.5vmin] text-center text-3xl md:text-[3.5vmin]">📉</div>
                    <h3 className="mb-2 md:mb-[1.5vmin] text-center text-lg md:text-[2.4vmin] font-black uppercase tracking-widest text-red-300">
                      Tax Office
                    </h3>
                    <div className="space-y-2 md:space-y-[1vmin] text-xs sm:text-sm md:text-[1.35vmin] text-gray-300">
                      <p className="font-bold text-white">Fixed amounts:</p>
                      <p>• Income Tax → Pay <span className="text-red-400 font-bold">$100</span></p>
                      <p>• Fixed Tax → Pay <span className="text-red-400 font-bold">$200</span></p>
                      <p>• Luxury Tax → Pay <span className="text-red-400 font-bold">$250</span></p>
                      <p className="mt-2 text-gray-400">Tax is mandatory when you land here.</p>
                    </div>
                  </>
                )}

                {specialModal === "resthouse" && (
                  <>
                    <div className="mb-2 md:mb-[1.5vmin] text-center text-3xl md:text-[3.8vmin]">🏨</div>
                    <h3 className="mb-1 md:mb-[1vmin] text-center text-lg md:text-[2.4vmin] font-black uppercase tracking-widest text-emerald-400">
                      Rest House Pot
                    </h3>
                    <div className="mb-3 md:mb-[1.8vmin] flex flex-col items-center justify-center rounded-xl md:rounded-[1.2vmin] border-2 border-emerald-400/40 bg-emerald-950/40 p-3 md:p-[1.6vmin] text-center">
                      <span className="text-xs md:text-[1.2vmin] font-bold uppercase tracking-wider text-gray-300">Current JackPot:</span>
                      <span className="text-2xl md:text-[3.2vmin] font-black text-emerald-300 drop-shadow-lg">
                        ${restHousePot.toLocaleString()}
                      </span>
                    </div>
                    <div className="space-y-1.5 md:space-y-[0.8vmin] text-xs sm:text-sm md:text-[1.3vmin] text-gray-300">
                      <p>• All luxury taxes, fines, bail, and club fees accumulate in this pot.</p>
                      <p>• Whoever lands directly on <span className="font-bold text-white">REST HOUSE</span> collects all stored money!</p>
                      <p>• You also take a relaxing rest for one turn.</p>
                    </div>
                  </>
                )}

                <button
                  onClick={() => setSpecialModal(null)}
                  className="mt-4 md:mt-[2.5vmin] w-full flex items-center justify-center min-h-[44px] rounded-xl md:rounded-[1vmin] bg-white/10 py-2.5 md:py-[1.3vmin] text-xs sm:text-sm md:text-[1.3vmin] font-bold text-white hover:bg-white/20 active:scale-95 cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          )}

          {/* ================= MOVEMENT CARD SELECTOR ================= */}
          {showCardSelector && (
            <div
              className="fixed inset-0 z-[110] flex items-center justify-center bg-black/75 p-2 sm:p-3 md:p-[4vmin] backdrop-blur-md overflow-y-auto"
              onClick={() => {
                setShowCardSelector(false);
                setSelectedCardValue(null);
              }}
            >
              <div
                className="w-full max-w-[380px] md:w-[48vmin] max-h-[92dvh] overflow-y-auto rounded-2xl md:rounded-[1.8vmin] border border-emerald-500/30 bg-[#111018] p-4 sm:p-5 md:p-[2.8vmin] shadow-xl my-auto"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="mb-1 md:mb-[0.6vmin] text-center text-lg md:text-[2.6vmin] font-black uppercase tracking-widest text-white">
                  Movement Card
                </div>
                <p className="mb-4 md:mb-[2vmin] text-center text-xs md:text-[1.2vmin] text-gray-400">
                  Choose how many spaces to move. Card recharges when you pass START.
                </p>

                <div className="grid grid-cols-3 gap-2.5 md:gap-[1vmin]">
                  {[1, 2, 3, 4, 5, 6].map((value) => (
                    <button
                      key={value}
                      onClick={() => setSelectedCardValue(value)}
                      className={`flex items-center justify-center min-h-[48px] rounded-xl md:rounded-[1vmin] border py-3 md:py-[1.8vmin] text-lg md:text-[2.6vmin] font-black transition-all active:scale-95 cursor-pointer ${selectedCardValue === value
                          ? "scale-105 border-emerald-400 bg-emerald-500/20 text-emerald-300"
                          : "border-white/10 bg-white/[0.03] text-white hover:border-white/30"
                        }`}
                    >
                      {value}
                    </button>
                  ))}
                </div>

                <div className="mt-4 md:mt-[2vmin] flex gap-2 md:gap-[1vmin]">
                  <button
                    onClick={() => {
                      setShowCardSelector(false);
                      setSelectedCardValue(null);
                    }}
                    className="flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] bg-white/5 py-2.5 px-2 md:py-[1.2vmin] text-xs sm:text-sm md:text-[1.2vmin] font-bold text-gray-400 hover:bg-white/10 active:scale-95 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={confirmSkillCard}
                    disabled={!selectedCardValue}
                    className="flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] bg-gradient-to-r from-emerald-600 to-teal-600 py-2.5 px-2 md:py-[1.2vmin] text-xs sm:text-sm md:text-[1.2vmin] font-black uppercase text-white active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                  >
                    Confirm {selectedCardValue ? `→ ${selectedCardValue}` : ""}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ================= GAME OVER ================= */}
          {winner && (
            <div className="fixed inset-0 z-[130] flex items-center justify-center bg-[#050508]/95 p-3 backdrop-blur-sm overflow-y-auto">
              <div className="w-full max-w-[400px] md:w-[46vmin] max-h-[94dvh] overflow-y-auto my-auto rounded-2xl md:rounded-[1.8vmin] border border-purple-400/25 bg-[#0f0c16] p-5 md:p-[3vmin] text-center shadow-[0_0_5vmin_rgba(139,92,246,0.55),0_0_12vmin_rgba(139,92,246,0.3)]">
                <div className="mx-auto mb-3 md:mb-[1.4vmin] flex h-14 w-14 md:h-[6.4vmin] md:w-[6.4vmin] items-center justify-center rounded-2xl md:rounded-[1.4vmin] border border-purple-400/30 bg-purple-500/15 text-3xl md:text-[3.6vmin] shadow-[0_0_2.4vmin_rgba(139,92,246,0.45)]">
                  🏆
                </div>
                <h2 className="text-2xl md:text-[3vmin] font-black uppercase tracking-widest text-white">
                  Game Over
                </h2>
                <p className="mt-2 md:mt-[1vmin] text-base md:text-[1.7vmin] font-black tracking-wide text-purple-200">
                  {winner.id === 0 ? "Match Ended" : `${winner.name} wins!`}
                </p>
                <p className="mt-1.5 md:mt-[0.7vmin] text-xs md:text-[1.15vmin] font-bold uppercase tracking-widest text-gray-400">
                  {winner.id === 0 ? "No players remain in this room." : "Every other player has gone bankrupt."}
                </p>
                <div className="my-4 md:my-[2vmin] h-[1px] md:h-[0.1vmin] w-full bg-white/10" />
                <div className="flex flex-col gap-2.5 md:gap-[1.1vmin]">
                  <button
                    type="button"
                    onClick={handleReturnToLobby}
                    className="w-full flex items-center justify-center min-h-[48px] rounded-xl md:rounded-[1vmin] border border-purple-400/60 bg-gradient-to-r from-violet-600 via-purple-600 to-fuchsia-600 px-4 py-3 md:px-[2vmin] md:py-[1.35vmin] text-sm md:text-[1.4vmin] font-black uppercase tracking-widest text-white shadow-[0_0_2.4vmin_rgba(168,85,247,0.75),0_0_6vmin_rgba(139,92,246,0.4)] transition-all hover:scale-[1.02] hover:from-violet-500 hover:via-purple-500 hover:to-fuchsia-500 hover:shadow-[0_0_3.2vmin_rgba(168,85,247,0.95),0_0_9vmin_rgba(139,92,246,0.55)] active:scale-95 cursor-pointer"
                  >
                    Back to Same Lobby
                  </button>
                  <button
                    type="button"
                    onClick={handleNewGame}
                    className="w-full flex items-center justify-center min-h-[46px] rounded-xl md:rounded-[1vmin] border border-purple-400/30 bg-[#181226] px-4 py-2.5 md:px-[2vmin] md:py-[1.2vmin] text-xs sm:text-sm md:text-[1.3vmin] font-black uppercase tracking-widest text-purple-200 transition-all hover:scale-[1.02] hover:border-purple-300/60 hover:bg-[#221936] hover:text-white active:scale-95 cursor-pointer"
                  >
                    Return to Main Screen
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ================= BANKRUPT CONFIRMATION MODAL ================= */}
          {showBankruptModal && bankruptCandidateId !== null && (
            <div
              className="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-2 sm:p-3 md:p-[4vmin] backdrop-blur-md overflow-y-auto"
              onClick={() => setShowBankruptModal(false)}
            >
              <div
                className="w-full max-w-[380px] md:w-[44vmin] max-h-[92dvh] overflow-y-auto rounded-2xl md:rounded-[1.8vmin] border border-red-500/40 bg-[#120f1d] p-4 sm:p-5 md:p-[2.6vmin] text-center shadow-2xl my-auto"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="mb-2 md:mb-[0.8vmin] text-3xl md:text-[3.8vmin]">🏳️</div>
                <h3 className="mb-1 md:mb-[0.5vmin] text-lg md:text-[2.2vmin] font-black uppercase tracking-wider text-red-400">
                  Declare Bankruptcy
                </h3>
                {(() => {
                  const targetPlayer = players.find((p) => p.id === bankruptCandidateId);
                  if (!targetPlayer) return null;
                  const ownedProps = BOARD_TILES.filter((t) => propertyOwnership[t.id] === targetPlayer.id);

                  return (
                    <>
                      <p className="text-xs sm:text-sm md:text-[1.25vmin] text-gray-200">
                        Are you sure{" "}
                        <span className="font-bold" style={{ color: targetPlayer.color }}>
                          {targetPlayer.name}
                        </span>{" "}
                        wants to surrender and declare bankruptcy?
                      </p>
                      <p className="mt-2 md:mt-[0.8vmin] text-[11px] sm:text-xs md:text-[1.05vmin] text-gray-400">
                        Whoever clicks this gets out immediately. All {ownedProps.length} propert{ownedProps.length === 1 ? "y" : "ies"} will be returned to the bank.
                      </p>
                      <div className="mt-4 md:mt-[2.2vmin] flex gap-2 md:gap-[1vmin]">
                        <button
                          onClick={() => setShowBankruptModal(false)}
                          className="flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] bg-white/10 py-2.5 px-2 md:py-[1.1vmin] text-xs sm:text-sm md:text-[1.2vmin] font-bold text-gray-300 hover:bg-white/20 active:scale-95 cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          onClick={() => handleVoluntaryBankruptcy(targetPlayer.id)}
                          className="flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] bg-gradient-to-r from-red-600 to-rose-600 py-2.5 px-2 md:py-[1.1vmin] text-xs sm:text-sm md:text-[1.2vmin] font-black uppercase text-white shadow-lg shadow-red-600/30 hover:brightness-110 active:scale-95 cursor-pointer"
                        >
                          Yes, Bankrupt
                        </button>
                      </div>
                    </>
                  );
                })()}
              </div>
            </div>
          )}

          {/* ================= CREATE / NEGOTIATE TRADE MODAL ================= */}
          {activeTradeModal === "create" && currentPlayer && (
            <div
              className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-2 sm:p-4 md:p-[2vmin] backdrop-blur-md overflow-y-auto"
              onClick={() => setActiveTradeModal(null)}
            >
              <div
                className="relative flex max-h-[92dvh] w-full max-w-[850px] md:w-[88vmin] flex-col overflow-hidden rounded-2xl md:rounded-[2vmin] border-2 border-purple-500/50 bg-[#120c24] text-white shadow-[0_0_5vmin_rgba(139,92,246,0.45)] my-auto"
                onClick={(e) => e.stopPropagation()}
              >
                {/* Header */}
                <div className="relative border-b border-purple-500/30 bg-[#181133] py-3 px-10 md:py-[1.8vmin] text-center">
                  <h3 className="text-base sm:text-lg md:text-[2.3vmin] font-black uppercase tracking-wider text-white flex items-center justify-center gap-2 md:gap-[0.8vmin]">
                    <span>🤝</span>
                    <span>{negotiatingTradeId ? "Negotiate Trade Offer" : "Create Trade Offer"}</span>
                  </h3>
                  <p className="mt-0.5 md:mt-[0.2vmin] text-[11px] sm:text-xs md:text-[1.1vmin] font-medium text-gray-300">
                    Exchange cash and property ownership with any active player
                  </p>
                  <button
                    onClick={() => setActiveTradeModal(null)}
                    aria-label="Close modal"
                    className="absolute right-2.5 top-2.5 md:right-[1.8vmin] md:top-[1.6vmin] flex h-10 w-10 md:h-[3.4vmin] md:w-[3.4vmin] items-center justify-center rounded-full bg-white/10 text-sm md:text-[1.5vmin] text-gray-300 transition hover:bg-white/20 hover:text-white cursor-pointer"
                    title="Close Modal"
                  >
                    ✕
                  </button>
                </div>

                {/* Target Player Selector (Tabs) */}
                {alivePlayers.filter((p) => p.id !== currentPlayer.id).length > 0 && (
                  <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 md:gap-[1vmin] border-b border-white/10 bg-[#160e2e] px-3 py-2 md:px-[2.4vmin] md:py-[1.2vmin]">
                    <span className="text-xs md:text-[1.2vmin] font-black uppercase tracking-wider text-purple-300 shrink-0">
                      Trade Partner:
                    </span>
                    <div className="flex flex-wrap gap-1.5 md:gap-[0.8vmin]">
                      {alivePlayers
                        .filter((p) => p.id !== currentPlayer.id)
                        .map((partner) => {
                          const isSelected = tradeDraftTargetId === partner.id;
                          return (
                            <button
                              key={partner.id}
                              onClick={() => {
                                setTradeDraftTargetId(partner.id);
                                setTradeDraftRequestedMoney(0);
                                setTradeDraftRequestedPropIds([]);
                              }}
                              className={`flex items-center gap-1.5 md:gap-[0.7vmin] min-h-[38px] rounded-lg md:rounded-[0.9vmin] px-3 py-1.5 md:px-[1.5vmin] md:py-[0.65vmin] text-xs md:text-[1.25vmin] font-black transition-all cursor-pointer ${isSelected
                                  ? "border-2 border-cyan-300 bg-gradient-to-r from-purple-600 via-indigo-600 to-cyan-600 text-white shadow-[0_0_1.5vmin_rgba(6,182,212,0.5)] scale-[1.03]"
                                  : "border border-white/15 bg-white/5 text-gray-200 hover:border-purple-400/60 hover:bg-white/10"
                                }`}
                            >
                              <span className="h-3 w-3 md:h-[1.2vmin] md:w-[1.2vmin] rounded-full shadow" style={{ backgroundColor: partner.color }} />
                              <span>{partner.name || `Player ${partner.id}`}</span>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                )}

                {/* Dual-Column Trade Content */}
                {(() => {
                  const targetPlayer = players.find((p) => p.id === tradeDraftTargetId);
                  const initiatorProps = BOARD_TILES.filter((t) => propertyOwnership[t.id] === currentPlayer.id);
                  const targetProps = targetPlayer
                    ? BOARD_TILES.filter((t) => propertyOwnership[t.id] === targetPlayer.id)
                    : [];

                  return (
                    <div className="flex flex-col md:flex-row flex-1 overflow-y-auto p-3 sm:p-4 md:p-[2.4vmin] gap-3 md:gap-[1vmin]">
                      {/* Left Column: Initiator (Your Offer) */}
                      <div className="flex flex-1 flex-col gap-[1.5vmin] pr-[1.4vmin]">
                        <div className="flex items-center justify-between border-b border-purple-500/20 pb-2 md:pb-[0.8vmin]">
                          <div className="flex items-center gap-1.5 md:gap-[0.8vmin]">
                            <span className="h-3 w-3 md:h-[1.8vmin] md:w-[1.8vmin] rounded-full shadow-md" style={{ backgroundColor: currentPlayer.color }} />
                            <span className="text-xs sm:text-sm md:text-[1.75vmin] font-black text-white">
                              {currentPlayer.name || `Player ${currentPlayer.id}`}
                            </span>
                            <span className="rounded-full bg-purple-500/25 border border-purple-400/50 px-2 py-0.5 md:px-[0.8vmin] md:py-[0.15vmin] text-[10px] md:text-[0.9vmin] font-black uppercase text-purple-200">
                              You
                            </span>
                          </div>
                          <span className="text-xs md:text-[1.25vmin] font-bold text-gray-300">
                            Balance: <span className="font-mono text-xs sm:text-sm md:text-[1.45vmin] font-black text-emerald-400">${currentPlayer.money.toLocaleString()}</span>
                          </span>
                        </div>

                        {/* Cash Slider */}
                        <div className="flex flex-col gap-1.5 md:gap-[0.8vmin] rounded-xl md:rounded-[1.2vmin] border border-purple-500/30 bg-[#181133] p-2.5 md:p-[1.4vmin]">
                          <div className="flex items-center justify-between text-xs md:text-[1.2vmin] font-black text-purple-200 uppercase tracking-wide">
                            <span>💵 Offer Cash:</span>
                            <span className="rounded-full border border-purple-400/80 bg-purple-900/80 px-2.5 py-0.5 md:px-[1.6vmin] md:py-[0.3vmin] font-mono text-xs sm:text-sm md:text-[1.55vmin] font-black text-purple-100 shadow-[0_0_1vmin_rgba(168,85,247,0.4)]">
                              ${tradeDraftOfferedMoney.toLocaleString()}
                            </span>
                          </div>
                          <input
                            type="range"
                            min="0"
                            max={Math.max(0, currentPlayer.money)}
                            value={tradeDraftOfferedMoney}
                            onChange={(e) => setTradeDraftOfferedMoney(Math.min(currentPlayer.money, Math.max(0, Number(e.target.value))))}
                            className="h-7 md:h-[0.9vmin] w-full cursor-pointer accent-purple-500"
                          />
                          <div className="flex items-center justify-between text-[11px] md:text-[1.15vmin] font-mono font-bold text-gray-400">
                            <span>$0</span>
                            <span>${currentPlayer.money.toLocaleString()}</span>
                          </div>
                        </div>

                        {/* Properties Offered */}
                        <div className="flex flex-1 flex-col gap-1 md:gap-[0.8vmin]">
                          <div className="flex items-center justify-between">
                            <span className="text-xs md:text-[1.25vmin] font-black uppercase tracking-wider text-purple-300">
                              Properties to Give:
                            </span>
                            <span className="text-[11px] md:text-[1.1vmin] font-bold text-gray-400">
                              {tradeDraftOfferedPropIds.length} selected
                            </span>
                          </div>
                          <div className="flex max-h-48 md:max-h-[30vmin] min-h-[14vmin] flex-col gap-1 md:gap-[0.7vmin] overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden pr-[0.2vmin]">
                            {initiatorProps.length === 0 ? (
                              <div className="flex flex-1 flex-col items-center justify-center gap-1 md:gap-[0.6vmin] rounded-xl md:rounded-[1.2vmin] border border-white/10 bg-black/40 py-6 md:py-[3.5vmin] text-center shadow-inner">
                                <span className="text-xl md:text-[2.4vmin] opacity-70">🏚️</span>
                                <span className="text-xs sm:text-sm md:text-[1.35vmin] font-black text-gray-200">No Properties Owned</span>
                                <span className="text-[11px] md:text-[1.1vmin] text-gray-400">You don&apos;t own any properties to give in this trade</span>
                              </div>
                            ) : (
                              initiatorProps.map((tile) => {
                                const isSelected = tradeDraftOfferedPropIds.includes(tile.id);
                                return (
                                  <button
                                    key={tile.id}
                                    type="button"
                                    onClick={() =>
                                      setTradeDraftOfferedPropIds((prev) =>
                                        prev.includes(tile.id) ? prev.filter((id) => id !== tile.id) : [...prev, tile.id]
                                      )
                                    }
                                    className={`flex items-center justify-between min-h-[44px] rounded-xl md:rounded-[1vmin] px-3 py-2 md:px-[1.4vmin] md:py-[1vmin] transition-all cursor-pointer ${isSelected
                                        ? "border-2 border-purple-300 bg-gradient-to-r from-purple-700 via-indigo-700 to-purple-800 text-white shadow-[0_0_1.6vmin_rgba(168,85,247,0.6)] scale-[1.01]"
                                        : "border border-white/15 bg-[#1b1438] text-gray-200 hover:border-purple-400/60 hover:bg-[#231b47] hover:text-white"
                                      }`}
                                  >
                                    <div className="flex items-center gap-2 md:gap-[0.9vmin]">
                                      {renderTileIconOrFlag(tile, "w-6 h-4 md:w-[2.6vmin] md:h-[1.8vmin]")}
                                      <span className="text-xs sm:text-sm md:text-[1.4vmin] font-black tracking-wide text-white">{tile.name}</span>
                                      {propertyMortgaged[tile.id] && (
                                        <span className="rounded bg-amber-950/90 px-1.5 py-0.5 text-[9px] md:text-[0.85vmin] font-black uppercase tracking-wider text-amber-300 border border-amber-500/50">
                                          Mortgaged
                                        </span>
                                      )}
                                      {isSelected && <span className="text-xs md:text-[1.2vmin] font-black text-purple-200">✓</span>}
                                    </div>
                                    <span className="font-mono text-xs sm:text-sm md:text-[1.45vmin] font-black text-emerald-400 drop-shadow">
                                      {tile.price}
                                    </span>
                                  </button>
                                );
                              })
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Center Divider with ↔ */}
                      <div className="relative flex flex-row md:flex-col items-center justify-center py-1 md:px-[0.8vmin]">
                        <div className="w-full md:w-[0.25vmin] h-[1px] md:h-full bg-purple-500/30" />
                        <div className="absolute flex h-7 w-7 md:h-[3.8vmin] md:w-[3.8vmin] items-center justify-center rounded-full border-2 border-purple-300 bg-[#211642] text-xs md:text-[1.6vmin] text-purple-200 shadow-[0_0_1.6vmin_rgba(168,85,247,0.5)]">
                          ↔
                        </div>
                      </div>

                      {/* Right Column: Target Player (Requested from them) */}
                      <div className="flex flex-1 flex-col gap-2.5 md:gap-[1.5vmin] md:pl-[1.4vmin]">
                        {targetPlayer ? (
                          <>
                            <div className="flex items-center justify-between border-b border-cyan-500/20 pb-2 md:pb-[0.8vmin]">
                              <div className="flex items-center gap-1.5 md:gap-[0.8vmin]">
                                <span className="h-3 w-3 md:h-[1.8vmin] md:w-[1.8vmin] rounded-full shadow-md" style={{ backgroundColor: targetPlayer.color }} />
                                <span className="text-xs sm:text-sm md:text-[1.75vmin] font-black text-white">
                                  {targetPlayer.name || `Player ${targetPlayer.id}`}
                                </span>
                              </div>
                              <span className="text-xs md:text-[1.25vmin] font-bold text-gray-300">
                                Balance: <span className="font-mono text-xs sm:text-sm md:text-[1.45vmin] font-black text-emerald-400">${targetPlayer.money.toLocaleString()}</span>
                              </span>
                            </div>

                            {/* Cash Slider for Target */}
                            <div className="flex flex-col gap-1.5 md:gap-[0.8vmin] rounded-xl md:rounded-[1.2vmin] border border-cyan-500/30 bg-[#111933] p-2.5 md:p-[1.4vmin]">
                              <div className="flex items-center justify-between text-xs md:text-[1.2vmin] font-black text-cyan-200 uppercase tracking-wide">
                                <span>💵 Ask Cash:</span>
                                <span className="rounded-full border border-cyan-400/80 bg-cyan-950/80 px-2.5 py-0.5 md:px-[1.6vmin] md:py-[0.3vmin] font-mono text-xs sm:text-sm md:text-[1.55vmin] font-black text-cyan-100 shadow-[0_0_1vmin_rgba(6,182,212,0.4)]">
                                  ${tradeDraftRequestedMoney.toLocaleString()}
                                </span>
                              </div>
                              <input
                                type="range"
                                min="0"
                                max={Math.max(0, targetPlayer.money)}
                                value={tradeDraftRequestedMoney}
                                onChange={(e) => setTradeDraftRequestedMoney(Math.min(targetPlayer.money, Math.max(0, Number(e.target.value))))}
                                className="h-7 md:h-[0.9vmin] w-full cursor-pointer accent-cyan-500"
                              />
                              <div className="flex items-center justify-between text-[11px] md:text-[1.15vmin] font-mono font-bold text-gray-400">
                                <span>$0</span>
                                <span>${targetPlayer.money.toLocaleString()}</span>
                              </div>
                            </div>

                            {/* Properties Requested from Target */}
                            <div className="flex flex-1 flex-col gap-1 md:gap-[0.8vmin]">
                              <div className="flex items-center justify-between">
                                <span className="text-xs md:text-[1.25vmin] font-black uppercase tracking-wider text-cyan-300">
                                  Properties to Receive:
                                </span>
                                <span className="text-[11px] md:text-[1.1vmin] font-bold text-gray-400">
                                  {tradeDraftRequestedPropIds.length} selected
                                </span>
                              </div>
                              <div className="flex max-h-48 md:max-h-[30vmin] min-h-[14vmin] flex-col gap-1 md:gap-[0.7vmin] overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden pr-[0.2vmin]">
                                {targetProps.length === 0 ? (
                                  <div className="flex flex-1 flex-col items-center justify-center gap-1 md:gap-[0.6vmin] rounded-xl md:rounded-[1.2vmin] border border-white/10 bg-black/40 py-6 md:py-[3.5vmin] text-center shadow-inner">
                                    <span className="text-xl md:text-[2.4vmin] opacity-70">🏚️</span>
                                    <span className="text-xs sm:text-sm md:text-[1.35vmin] font-black text-gray-200">No Properties Owned</span>
                                    <span className="text-[11px] md:text-[1.1vmin] text-gray-400">{targetPlayer.name} doesn&apos;t own any properties to give</span>
                                  </div>
                                ) : (
                                  targetProps.map((tile) => {
                                    const isSelected = tradeDraftRequestedPropIds.includes(tile.id);
                                    return (
                                      <button
                                        key={tile.id}
                                        type="button"
                                        onClick={() =>
                                          setTradeDraftRequestedPropIds((prev) =>
                                            prev.includes(tile.id) ? prev.filter((id) => id !== tile.id) : [...prev, tile.id]
                                          )
                                        }
                                        className={`flex items-center justify-between min-h-[44px] rounded-xl md:rounded-[1vmin] px-3 py-2 md:px-[1.4vmin] md:py-[1vmin] transition-all cursor-pointer ${isSelected
                                            ? "border-2 border-cyan-300 bg-gradient-to-r from-indigo-700 via-cyan-700 to-indigo-800 text-white shadow-[0_0_1.6vmin_rgba(6,182,212,0.6)] scale-[1.01]"
                                            : "border border-white/15 bg-[#141b38] text-gray-200 hover:border-cyan-400/60 hover:bg-[#1a2347] hover:text-white"
                                          }`}
                                      >
                                        <div className="flex items-center gap-2 md:gap-[0.9vmin]">
                                          {renderTileIconOrFlag(tile, "w-6 h-4 md:w-[2.6vmin] md:h-[1.8vmin]")}
                                          <span className="text-xs sm:text-sm md:text-[1.4vmin] font-black tracking-wide text-white">{tile.name}</span>
                                          {propertyMortgaged[tile.id] && (
                                            <span className="rounded bg-amber-950/90 px-1.5 py-0.5 text-[9px] md:text-[0.85vmin] font-black uppercase tracking-wider text-amber-300 border border-amber-500/50">
                                              Mortgaged
                                            </span>
                                          )}
                                          {isSelected && <span className="text-xs md:text-[1.2vmin] font-black text-cyan-200">✓</span>}
                                        </div>
                                        <span className="font-mono text-xs sm:text-sm md:text-[1.45vmin] font-black text-emerald-400 drop-shadow">
                                          {tile.price}
                                        </span>
                                      </button>
                                    );
                                  })
                                )}
                              </div>
                            </div>
                          </>
                        ) : (
                          <div className="flex h-full items-center justify-center text-gray-300 font-bold text-xs sm:text-sm md:text-[1.3vmin] py-6 md:py-0">
                            Select a player to start trading
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Modal Footer */}
                <div className="flex items-center justify-between border-t border-purple-500/30 bg-[#181133] px-3 py-2.5 md:px-[2.4vmin] md:py-[1.5vmin] gap-2">
                  <button
                    onClick={() => setActiveTradeModal(null)}
                    className="flex items-center justify-center min-h-[44px] rounded-xl md:rounded-[1vmin] border border-white/20 bg-white/5 px-4 py-2 md:px-[2.2vmin] md:py-[1vmin] text-xs sm:text-sm md:text-[1.25vmin] font-bold text-gray-300 transition hover:bg-white/15 hover:text-white active:scale-95 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleSendTrade}
                    disabled={!tradeDraftTargetId}
                    className="flex items-center justify-center gap-1.5 md:gap-[0.8vmin] min-h-[44px] rounded-xl md:rounded-[1vmin] bg-gradient-to-r from-purple-600 via-indigo-600 to-cyan-600 px-4 py-2 md:px-[3.5vmin] md:py-[1.2vmin] text-xs sm:text-sm md:text-[1.45vmin] font-black uppercase tracking-wider text-white shadow-[0_0_2.5vmin_rgba(139,92,246,0.55)] transition hover:brightness-110 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                  >
                    <span className="text-sm md:text-[1.6vmin]">✈️</span>
                    <span>{negotiatingTradeId ? "Send Counter-Offer" : "Send Trade Offer"}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ================= VIEW TRADE MODAL ================= */}
          {activeTradeModal === "view" && selectedTradeId && (
            <div
              className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-2 sm:p-4 md:p-[2vmin] backdrop-blur-md overflow-y-auto"
              onClick={() => setActiveTradeModal(null)}
            >
              {(() => {
                const trade = trades.find((t) => t.id === selectedTradeId);
                if (!trade) {
                  return (
                    <div className="rounded-2xl md:rounded-[1.4vmin] bg-[#120d24] p-6 md:p-[3vmin] text-center text-white my-auto" onClick={(e) => e.stopPropagation()}>
                      <p className="text-sm md:text-[1.3vmin]">Trade not found or already completed.</p>
                      <button onClick={() => setActiveTradeModal(null)} className="mt-4 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.8vmin] bg-white/10 px-4 py-2 md:px-[2vmin] md:py-[0.8vmin] text-xs sm:text-sm md:text-[1.1vmin] mx-auto cursor-pointer">
                        Close
                      </button>
                    </div>
                  );
                }

                const initiator = players.find((p) => p.id === trade.initiatorId);
                const target = players.find((p) => p.id === trade.targetId);
                const isViewerSender = currentPlayer?.id === trade.initiatorId;
                const isViewerRecipient = currentPlayer?.id === trade.targetId;
                const initiatorOfferedTiles = BOARD_TILES.filter((t) => trade.initiatorPropertyIds.includes(t.id));
                const targetRequestedTiles = BOARD_TILES.filter((t) => trade.targetPropertyIds.includes(t.id));

                return (
                  <div
                    className="relative flex max-h-[92dvh] w-full max-w-[850px] md:w-[86vmin] flex-col overflow-hidden rounded-2xl md:rounded-[2vmin] border-2 border-purple-500/40 bg-[#120d24] text-white shadow-[0_0_4.5vmin_rgba(139,92,246,0.35)] my-auto"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {/* Header */}
                    <div className="relative border-b border-purple-500/25 bg-[#17112e] py-3 px-10 md:py-[1.5vmin] text-center">
                      <h3 className="text-base sm:text-lg md:text-[2.2vmin] font-black uppercase tracking-wider text-white">
                        View Trade
                      </h3>
                      <button
                        onClick={() => setActiveTradeModal(null)}
                        aria-label="Close modal"
                        className="absolute right-2.5 top-2.5 md:right-[1.6vmin] md:top-[1.4vmin] flex h-10 w-10 md:h-[3.2vmin] md:w-[3.2vmin] items-center justify-center rounded-full bg-white/10 text-sm md:text-[1.4vmin] text-gray-300 transition hover:bg-white/20 hover:text-white cursor-pointer"
                        title="Close"
                      >
                        ✕
                      </button>
                    </div>

                    {/* Body: Two Columns */}
                    <div className="flex flex-col md:flex-row flex-1 overflow-y-auto p-3 sm:p-4 md:p-[2.4vmin] gap-3">
                      {/* Left: Initiator terms */}
                      <div className="flex flex-1 flex-col gap-2.5 md:gap-[1.4vmin] md:pr-[1.8vmin]">
                        <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                          <span className="h-4 w-4 md:h-[1.6vmin] md:w-[1.6vmin] rounded-full" style={{ backgroundColor: initiator?.color }} />
                          <span className="text-sm md:text-[1.6vmin] font-black text-white">
                            {initiator?.name || `Player ${trade.initiatorId}`}
                          </span>
                          {isViewerSender && (
                            <span className="rounded-full bg-purple-500/20 px-2 py-0.5 md:px-[0.7vmin] md:py-[0.1vmin] text-[10px] md:text-[0.85vmin] font-black uppercase text-purple-300">
                              You
                            </span>
                          )}
                        </div>

                        {/* Cash Offered Badge */}
                        <div className="flex items-center justify-between rounded-xl md:rounded-[1.2vmin] border border-purple-500/30 bg-[#191336] p-2.5 md:p-[1.2vmin]">
                          <span className="text-xs md:text-[1.15vmin] font-bold text-gray-400 uppercase tracking-wide">
                            Offered Cash:
                          </span>
                          <span className="rounded-full border border-purple-400/80 bg-purple-900/60 px-3 py-1 md:px-[1.8vmin] md:py-[0.4vmin] font-mono text-sm md:text-[1.6vmin] font-black text-purple-200 shadow">
                            ${trade.initiatorMoney.toLocaleString()}
                          </span>
                        </div>

                        {/* Offered Properties */}
                        <div className="flex flex-col gap-1.5 md:gap-[0.8vmin]">
                          <span className="text-xs md:text-[1.15vmin] font-black uppercase tracking-wider text-gray-300">
                            Properties Offered ({initiatorOfferedTiles.length}):
                          </span>
                          <div className="flex max-h-40 md:max-h-[32vmin] flex-col gap-1.5 md:gap-[0.7vmin] overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden pr-[0.4vmin]">
                            {initiatorOfferedTiles.length === 0 ? (
                              <div className="rounded-xl md:rounded-[1vmin] border border-white/5 bg-black/20 py-4 md:py-[2.4vmin] text-center text-xs md:text-[1.15vmin] italic text-gray-500">
                                No properties offered ($ cash only)
                              </div>
                            ) : (
                              initiatorOfferedTiles.map((tile) => (
                                <div
                                  key={tile.id}
                                  className="flex items-center justify-between rounded-lg md:rounded-[0.9vmin] border border-purple-400/40 bg-[#1f173d] px-2.5 py-2 md:px-[1.2vmin] md:py-[0.9vmin] min-h-[40px]"
                                >
                                  <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                                    {renderTileIconOrFlag(tile)}
                                    <span className="text-xs md:text-[1.35vmin] font-black text-white">{tile.name}</span>
                                    {propertyMortgaged[tile.id] && (
                                      <span className="rounded bg-amber-950/90 px-1.5 py-0.5 text-[9px] md:text-[0.85vmin] font-black uppercase tracking-wider text-amber-300 border border-amber-500/50">
                                        Mortgaged
                                      </span>
                                    )}
                                  </div>
                                  <span className="font-mono text-xs md:text-[1.4vmin] font-black text-emerald-400 drop-shadow">
                                    {tile.price}
                                  </span>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Center ↔ */}
                      <div className="relative flex flex-row md:flex-col items-center justify-center py-1 md:px-[1vmin]">
                        <div className="w-full md:w-[0.2vmin] h-[1px] md:h-full bg-purple-500/25" />
                        <div className="absolute flex h-7 w-7 md:h-[3.4vmin] md:w-[3.4vmin] items-center justify-center rounded-full border-2 border-purple-400 bg-[#1f163d] text-xs md:text-[1.5vmin] text-purple-200 shadow-[0_0_1.2vmin_rgba(168,85,247,0.4)]">
                          ↔
                        </div>
                      </div>

                      {/* Right: Target terms */}
                      <div className="flex flex-1 flex-col gap-2.5 md:gap-[1.4vmin] md:pl-[1.8vmin]">
                        <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                          <span className="h-4 w-4 md:h-[1.6vmin] md:w-[1.6vmin] rounded-full" style={{ backgroundColor: target?.color }} />
                          <span className="text-sm md:text-[1.6vmin] font-black text-white">
                            {target?.name || `Player ${trade.targetId}`}
                          </span>
                          {isViewerRecipient && (
                            <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 md:px-[0.7vmin] md:py-[0.1vmin] text-[10px] md:text-[0.85vmin] font-black uppercase text-emerald-300">
                              You
                            </span>
                          )}
                        </div>

                        {/* Cash Requested Badge */}
                        <div className="flex items-center justify-between rounded-xl md:rounded-[1.2vmin] border border-cyan-500/30 bg-[#141b33] p-2.5 md:p-[1.2vmin]">
                          <span className="text-xs md:text-[1.15vmin] font-bold text-gray-400 uppercase tracking-wide">
                            Requested Cash:
                          </span>
                          <span className="rounded-full border border-cyan-400/80 bg-cyan-950/60 px-3 py-1 md:px-[1.8vmin] md:py-[0.4vmin] font-mono text-sm md:text-[1.6vmin] font-black text-cyan-200 shadow">
                            ${trade.targetMoney.toLocaleString()}
                          </span>
                        </div>

                        {/* Requested Properties */}
                        <div className="flex flex-col gap-1.5 md:gap-[0.8vmin]">
                          <span className="text-xs md:text-[1.15vmin] font-black uppercase tracking-wider text-gray-300">
                            Properties Requested ({targetRequestedTiles.length}):
                          </span>
                          <div className="flex max-h-40 md:max-h-[32vmin] flex-col gap-1.5 md:gap-[0.7vmin] overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden pr-[0.4vmin]">
                            {targetRequestedTiles.length === 0 ? (
                              <div className="rounded-xl md:rounded-[1vmin] border border-white/5 bg-black/20 py-4 md:py-[2.4vmin] text-center text-xs md:text-[1.15vmin] italic text-gray-500">
                                No properties requested ($ cash only)
                              </div>
                            ) : (
                              targetRequestedTiles.map((tile) => (
                                <div
                                  key={tile.id}
                                  className="flex items-center justify-between rounded-lg md:rounded-[0.9vmin] border border-cyan-400/40 bg-[#16213d] px-2.5 py-2 md:px-[1.2vmin] md:py-[0.9vmin] min-h-[40px]"
                                >
                                  <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                                    {renderTileIconOrFlag(tile)}
                                    <span className="text-xs md:text-[1.35vmin] font-black text-white">{tile.name}</span>
                                    {propertyMortgaged[tile.id] && (
                                      <span className="rounded bg-amber-950/90 px-1.5 py-0.5 text-[9px] md:text-[0.85vmin] font-black uppercase tracking-wider text-amber-300 border border-amber-500/50">
                                        Mortgaged
                                      </span>
                                    )}
                                  </div>
                                  <span className="font-mono text-xs md:text-[1.4vmin] font-black text-emerald-400 drop-shadow">
                                    {tile.price}
                                  </span>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Footer Actions */}
                    <div className="flex items-center justify-between border-t border-purple-500/25 bg-[#17112e] px-3 py-2.5 md:px-[2.4vmin] md:py-[1.4vmin] gap-2">
                      {isViewerSender ? (
                        <div className="flex w-full items-center justify-center">
                          <button
                            onClick={() => handleCancelTrade(trade.id)}
                            className="flex items-center justify-center gap-2 md:gap-[0.8vmin] min-h-[44px] rounded-xl md:rounded-[1vmin] bg-gradient-to-r from-red-600 via-rose-600 to-red-700 px-5 py-2 md:px-[3.5vmin] md:py-[1.2vmin] text-xs sm:text-sm md:text-[1.4vmin] font-black uppercase tracking-wider text-white shadow-lg shadow-red-600/40 transition hover:brightness-110 active:scale-95 cursor-pointer"
                          >
                            <span>✕</span>
                            <span>Delete Trade</span>
                          </button>
                        </div>
                      ) : isViewerRecipient ? (
                        <div className="flex w-full flex-wrap sm:flex-nowrap items-center justify-between gap-2 md:gap-[1.2vmin]">
                          <button
                            onClick={() => handleDeclineTrade(trade.id)}
                            className="flex-1 sm:flex-initial flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[1vmin] border border-red-500/40 bg-red-950/40 px-4 py-2 md:px-[2.2vmin] md:py-[1.1vmin] text-xs sm:text-sm md:text-[1.25vmin] font-black uppercase text-red-300 transition hover:bg-red-900/60 active:scale-95 cursor-pointer"
                          >
                            ✕ Decline
                          </button>
                          <div className="flex flex-1 sm:flex-initial items-center gap-2 md:gap-[1.2vmin]">
                            <button
                              onClick={() => handleStartNegotiation(trade)}
                              className="flex-1 sm:flex-initial flex items-center justify-center gap-1.5 md:gap-[0.6vmin] min-h-[44px] rounded-lg md:rounded-[1vmin] bg-gradient-to-r from-amber-500 to-orange-600 px-3.5 py-2 md:px-[2.5vmin] md:py-[1.1vmin] text-xs sm:text-sm md:text-[1.35vmin] font-black uppercase tracking-wide text-white shadow-lg shadow-amber-500/30 transition hover:brightness-110 active:scale-95 cursor-pointer"
                            >
                              <span>🔄</span>
                              <span>Negotiate</span>
                            </button>
                            <button
                              onClick={() => handleAcceptTrade(trade.id)}
                              className="flex-1 sm:flex-initial flex items-center justify-center gap-1.5 md:gap-[0.6vmin] min-h-[44px] rounded-lg md:rounded-[1vmin] bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500 px-4 py-2 md:px-[3vmin] md:py-[1.1vmin] text-xs sm:text-sm md:text-[1.4vmin] font-black uppercase tracking-wide text-white shadow-[0_0_2vmin_rgba(16,185,129,0.5)] transition hover:brightness-110 active:scale-95 cursor-pointer"
                            >
                              <span>✓</span>
                              <span>Accept Trade</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-xs md:text-[1.15vmin] text-gray-400 font-medium truncate">
                            Spectating active trade between {initiator?.name || `Player ${trade.initiatorId}`} and {target?.name || `Player ${trade.targetId}`}
                          </span>
                          <button
                            onClick={() => setActiveTradeModal(null)}
                            className="flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.9vmin] bg-white/10 px-4 py-2 md:px-[2.4vmin] md:py-[0.9vmin] text-xs sm:text-sm md:text-[1.2vmin] font-bold text-white hover:bg-white/20 active:scale-95 cursor-pointer shrink-0"
                          >
                            Close
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {/* ================= MOBILE PLAYER HUD (MONEY & CARDS NEAR BOARD) =================
            Shown only on phone/tablet (< lg) while viewing the Board tab so the
            player's cash balance and cards (Movement Card, Jail Free, and owned
            property cards) stay visible right near the board without switching tabs. */}
        {mobileTab === "board" && (() => {
          const hudPlayer = myPlayer || players[0];
          const hudProperties = BOARD_TILES.filter((t) => propertyOwnership[t.id] === hudPlayer.id);
          const canUseMoveCard =
            isMyTurn &&
            enableMovementCards &&
            hasSkillCard &&
            !isRolling &&
            !isMoving &&
            gamePhase === "YOUR TURN" &&
            !winner &&
            !hudPlayer.inJail &&
            !hudPlayer.isResting;
          return (
            <div className="flex lg:hidden w-full max-w-[500px] shrink-0 flex-col gap-1.5 rounded-2xl border border-purple-500/25 bg-[#0f0c16]/95 px-3 py-2 shadow-[0_0_2.5vmin_rgba(139,92,246,0.2)]">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: hudPlayer.color }}
                  />
                  <span className="truncate text-xs font-black uppercase tracking-wider text-gray-200">
                    {hudPlayer.name}
                  </span>
                  <span className="font-mono text-base font-black tracking-tight text-emerald-400">
                    ${hudPlayer.money.toLocaleString()}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {enableMovementCards && (
                    <button
                      type="button"
                      onClick={openSkillCard}
                      disabled={!canUseMoveCard}
                      className={`rounded-lg border px-2 py-1 text-[10px] font-black uppercase tracking-wider transition ${
                        hasSkillCard
                          ? canUseMoveCard
                            ? "border-emerald-400/70 bg-emerald-500/20 text-emerald-200 shadow-[0_0_10px_rgba(16,185,129,0.35)] cursor-pointer active:scale-95"
                            : "border-emerald-500/30 bg-emerald-950/40 text-emerald-300/80 cursor-default"
                          : "border-white/10 bg-white/5 text-gray-500 cursor-default"
                      }`}
                    >
                      🃏 {hasSkillCard ? "Card" : "Used"}
                    </button>
                  )}
                  {(hudPlayer.jailCards ?? 0) > 0 && (
                    <span className="rounded-lg border border-amber-400/50 bg-amber-500/15 px-2 py-1 text-[10px] font-black uppercase tracking-wider text-amber-200">
                      🔓 Jail ×{hudPlayer.jailCards}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                {hudProperties.length === 0 ? (
                  <span className="text-[11px] font-semibold text-gray-500">
                    No property cards yet
                  </span>
                ) : (
                  hudProperties.map((tile) => {
                    const houses = propertyHouses[tile.id] || 0;
                    const isHotel = houses >= 5;
                    const isMortgaged = Boolean(propertyMortgaged[tile.id]);
                    return (
                      <button
                        key={tile.id}
                        type="button"
                        onClick={() => setActiveModal(tile)}
                        className={`flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-left transition active:scale-95 cursor-pointer ${
                          isMortgaged
                            ? "border-amber-500/40 bg-amber-950/30 opacity-75"
                            : "border-purple-400/25 bg-white/[0.05] hover:border-purple-400/50"
                        }`}
                      >
                        {tile.countryCode ? (
                          <div className="h-3.5 w-5 shrink-0 overflow-hidden rounded-sm border border-white/20">
                            <Flag code={tile.countryCode} className="h-full w-full object-cover" />
                          </div>
                        ) : (
                          <span className="text-xs leading-none">{tile.icon}</span>
                        )}
                        <span className="max-w-[84px] truncate text-[10px] font-black uppercase text-white">
                          {tile.name}
                        </span>
                        {houses > 0 && (
                          <span className="text-[10px] font-bold text-emerald-300">
                            {isHotel ? "🏨" : `🏠${houses > 1 ? houses : ""}`}
                          </span>
                        )}
                        {isMortgaged && (
                          <span className="text-[9px] font-black uppercase text-amber-300">M</span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          );
        })()}
        </div>

        {/* ================= RIGHT SIDEBAR - ALL PLAYERS & THEIR CARDS ================= */}
        <div className={`w-full max-w-[500px] lg:w-full lg:min-w-[36vmin] flex h-full max-h-full min-h-0 lg:h-[96vmin] lg:flex-1 flex-col self-center lg:self-start overflow-hidden lg:overflow-y-auto rounded-2xl lg:rounded-[1.4vmin] border border-white/10 bg-[#0f0c16]/95 p-3 lg:p-[1.3vmin] shadow-[0_0_2vmin_rgba(139,92,246,0.12)] ${mobileTab === "players" ? "flex" : "hidden lg:flex"}`}>
          {/* Room code pill + Leave button, relocated here from the centre
              console so the code stays visible while you play. */}
          {roomId && (
            <div className="mb-2 md:mb-[1.2vmin] flex shrink-0 flex-col gap-1.5 md:gap-[0.8vmin] rounded-xl md:rounded-[1vmin] border border-white/10 bg-black/40 p-2.5 md:p-[1vmin]">
              <div className="flex items-center justify-between px-1 md:px-[0.3vmin]">
                <span className="text-[11px] md:text-[1.05vmin] font-black uppercase tracking-widest text-gray-400">
                  Room code
                </span>
                <span className="text-[11px] md:text-[1.05vmin] font-bold text-gray-400">
                  {peerCount} online{roomRole === "host" ? " • host" : ""}
                  {sessionToken ? (
                    <span
                      className="ml-1 md:ml-[0.6vmin] text-emerald-400"
                      title={
                        myPlayerId
                          ? `Session saved as Player ${myPlayerId} — you'll rejoin this seat after a refresh`
                          : "Session saved — you'll rejoin this room after a refresh"
                      }
                    >
                      • saved{myPlayerId ? ` (P${myPlayerId})` : ""}
                    </span>
                  ) : null}
                </span>
              </div>

              <div className="flex flex-col gap-2 md:gap-[0.7vmin]">
                <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                  <button
                    onClick={handleCopyRoomCode}
                    title="Copy room code to clipboard"
                    className="flex min-w-0 flex-1 items-center justify-center gap-1.5 md:gap-[0.8vmin] min-h-[44px] rounded-xl md:rounded-[1vmin] border border-cyan-400/60 bg-cyan-500/15 px-3 py-2 md:px-[1.4vmin] md:py-[1vmin] shadow-md transition-all hover:scale-[1.02] hover:border-cyan-300 hover:bg-cyan-500/25 active:scale-95 cursor-pointer"
                  >
                    <span className="text-sm md:text-[1.6vmin] leading-none">{copiedCode ? "✓" : "🔑"}</span>
                    <span className="font-mono text-base md:text-[2vmin] font-black uppercase tracking-wider text-cyan-200">
                      {copiedCode ? "COPIED" : roomId}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={handleCopyInviteLink}
                    title={copiedLink ? "Invite link copied!" : copyLinkFailed ? "Copy failed — share code" : "Copy invite link"}
                    aria-label="Copy invite link"
                    className={`flex shrink-0 items-center justify-center h-[44px] w-[44px] md:h-[4.4vmin] md:w-[4.4vmin] rounded-xl md:rounded-[1vmin] border transition-all hover:scale-[1.05] active:scale-95 cursor-pointer ${
                      copiedLink
                        ? "border-emerald-400 bg-emerald-500/25 text-emerald-200 shadow-[0_0_15px_rgba(16,185,129,0.5)]"
                        : copyLinkFailed
                        ? "border-amber-400 bg-amber-500/25 text-amber-200"
                        : "border-purple-400/60 bg-purple-500/15 text-purple-200 hover:border-purple-300 hover:bg-purple-500/25 shadow-[0_0_12px_rgba(168,85,247,0.25)]"
                    }`}
                  >
                    <span className="text-base md:text-[1.8vmin] leading-none">
                      {copiedLink ? "✓" : copyLinkFailed ? "⚠️" : "🔗"}
                    </span>
                  </button>

                  <button
                    onClick={handleLeaveRoom}
                    title="Leave this room and return to the lobby"
                    className="flex shrink-0 items-center justify-center gap-1.5 md:gap-[0.6vmin] min-h-[44px] rounded-xl md:rounded-[1vmin] border border-red-400/70 bg-gradient-to-r from-red-500/35 to-red-600/20 px-3.5 py-2 md:px-[1.6vmin] md:py-[1vmin] text-xs md:text-[1.5vmin] font-black uppercase tracking-wide text-white shadow-[0_0_1.6vmin_rgba(239,68,68,0.5)] transition-all hover:scale-[1.04] hover:border-red-300 hover:from-red-500/60 hover:to-red-600/40 hover:shadow-[0_0_2.4vmin_rgba(239,68,68,0.85)] active:scale-95 cursor-pointer"
                  >
                    <span className="text-sm md:text-[1.7vmin] leading-none">🚪</span>
                    <span>Leave</span>
                  </button>
                </div>
              </div>

              <span className="px-1 md:px-[0.3vmin] text-[10px] md:text-[0.95vmin] text-gray-500">
                Share the code or invite link with friends to play together
              </span>
            </div>
          )}

          {isVoteKickOpen && (
            <>
              <div className="mb-2 md:mb-[0.8vmin] flex shrink-0 items-center justify-between px-1 md:px-[0.3vmin]">
                <h2 className="text-xs md:text-[1.4vmin] font-black uppercase tracking-widest text-white">
                  Players
                </h2>
                <span className="rounded-full border border-purple-500/40 bg-purple-500/20 px-2 py-0.5 md:px-[0.6vmin] md:py-[0.15vmin] text-[10px] md:text-[0.85vmin] font-bold text-purple-300 animate-pulse">
                  Vote Kick Mode
                </span>
              </div>

              <div className="flex shrink-0 flex-col gap-2 md:gap-[0.7vmin]">
            {players.map((player) => {
              const isSelected = selectedPlayerId === player.id;
              const isSelf = player.id === currentPlayer?.id;
              const isHostPlayer = player.id === (hostPlayerId ?? (roomRole === "host" && myPlayerId !== null ? myPlayerId : players[0]?.id ?? 1));
              const isTarget = isVoteKickOpen && !player.isBankrupt && !isSelf;

              const voters = kickVotes[player.id] || [];
              // Whether THIS seat's name is locked. Only the local player can edit
              // their own name, and only until they've entered the room — so the
              // lock is computed per-seat, not from one global flag.
              const lockForThisSeat = isSelf
                ? nameLocked
                : (identityLocked || !!player.hasEntered);
              const otherEligibleVoters = alivePlayers.filter((p) => p.id !== player.id);
              const totalOthers = otherEligibleVoters.length;
              const votes = voters.length;
              const hasCurrentVoted = currentPlayer ? voters.includes(currentPlayer.id) : false;

              return (
                <div
                  key={player.id}
                  onClick={() => {
                    if (isVoteKickOpen) {
                      if (isTarget && currentPlayer) {
                        togglePlayerKickVote(player.id, currentPlayer.id);
                      }
                    } else {
                      setSelectedPlayerId((prev) => (prev === player.id ? null : player.id));
                    }
                  }}
                  className={`flex items-center justify-between rounded-xl md:rounded-[1vmin] border px-3 py-2 md:px-[1.1vmin] md:py-[0.9vmin] text-left transition-all duration-200 ${player.isBankrupt
                      ? "opacity-30 grayscale cursor-not-allowed"
                      : isVoteKickOpen && isSelf
                        ? "opacity-30 grayscale-[30%] cursor-not-allowed border-white/5 bg-white/[0.02]"
                        : isVoteKickOpen && isTarget
                          ? hasCurrentVoted
                            ? "border-emerald-500/60 bg-emerald-500/10 cursor-pointer hover:bg-emerald-500/15"
                            : "border-purple-500/40 bg-purple-500/5 cursor-pointer hover:border-purple-400/60 hover:bg-purple-500/15"
                          : isSelected && !player.isCurrentPlayer
                            ? "ring-2 md:ring-[0.14vmin] ring-white/40 cursor-pointer"
                            : "cursor-pointer"
                    }`}
                  style={{
                    borderColor:
                      isVoteKickOpen && isSelf
                        ? "rgba(255,255,255,0.05)"
                        : isVoteKickOpen && isTarget
                          ? hasCurrentVoted
                            ? "#10b981aa"
                            : "rgba(168,85,247,0.4)"
                          : player.isCurrentPlayer
                            ? `${player.color}cc`
                            : "rgba(255,255,255,0.1)",
                    backgroundColor:
                      isVoteKickOpen && isSelf
                        ? "rgba(255,255,255,0.02)"
                        : isVoteKickOpen && isTarget
                          ? hasCurrentVoted
                            ? "rgba(16,185,129,0.08)"
                            : "rgba(168,85,247,0.08)"
                          : player.isCurrentPlayer
                            ? `${player.color}2e`
                            : "rgba(255,255,255,0.04)",
                    boxShadow:
                      !isVoteKickOpen && player.isCurrentPlayer
                        ? `0 0 1.6vmin ${player.color}88, inset 0 0 0.7vmin ${player.color}33`
                        : undefined,
                  }}
                >
                  <div className="flex items-center gap-2.5 md:gap-[1vmin]">
                    <div className="shrink-0">{renderPlayerFace(player, "clamp(32px, 4vmin, 44px)")}</div>
                    <div className="flex flex-col leading-tight">
                      {!isGameStarted ? (
                        <div
                          className="flex items-center gap-1.5 md:gap-[0.6vmin]"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {isHostPlayer && (
                            <span className="shrink-0 rounded bg-amber-500/20 border border-amber-400/50 px-1 py-0.5 text-[9px] md:text-[0.8vmin] font-black uppercase leading-none tracking-wider text-amber-300">
                              HOST
                            </span>
                          )}
                          <input
                            type="text"
                            value={player.name}
                            onChange={(e) => handlePlayerNameChange(player.id, e.target.value)}
                            onBlur={(e) => {
                              if (isSelf) commitName(e.target.value);
                            }}
                            disabled={lockForThisSeat || !isSelf}
                            placeholder={`Player ${player.id}`}
                            maxLength={PLAYER_NAME_MAX}
                            className="w-28 sm:w-36 md:w-[16.5vmin] cursor-pointer rounded border-0 bg-transparent p-0 text-sm md:text-[1.75vmin] font-black text-white placeholder:font-black placeholder:text-xs md:placeholder:text-[1.65vmin] placeholder:text-gray-400/90 focus:outline-none disabled:cursor-default"
                            title={nameLocked ? "Your name is locked once you enter the room" : "Click to edit player name"}
                          />
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5 md:gap-[0.5vmin]">
                          {isHostPlayer && (
                            <span className="shrink-0 rounded bg-amber-500/20 border border-amber-400/50 px-1 py-0.5 text-[9px] md:text-[0.8vmin] font-black uppercase leading-none tracking-wider text-amber-300">
                              HOST
                            </span>
                          )}
                          <span
                            className={`text-sm md:text-[1.8vmin] font-black tracking-wide text-white drop-shadow-[0_0.2vmin_0.4vmin_rgba(0,0,0,0.9)] ${isVoteKickOpen && isSelf ? "text-gray-400" : ""}`}
                          >
                            {player.name || `Player ${player.id}`}
                          </span>
                        </div>
                      )}

                      {player.isBankrupt ? (
                        <span className="text-[10px] md:text-[0.9vmin] text-red-400">BANKRUPT</span>
                      ) : isVoteKickOpen && isSelf ? (
                        <span className="text-[10px] md:text-[0.8vmin] font-medium text-gray-500">(Yourself)</span>
                      ) : isVoteKickOpen && isTarget ? (
                        <div className="mt-1 md:mt-[0.15vmin] flex items-center gap-1 md:gap-[0.3vmin]">
                          {otherEligibleVoters.map((voter) => {
                            const thisVoted = voters.includes(voter.id);
                            return (
                              <span
                                key={voter.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  togglePlayerKickVote(player.id, voter.id);
                                }}
                                className={`flex cursor-pointer items-center gap-1 md:gap-[0.2vmin] rounded-full border px-1.5 py-0.5 md:px-[0.45vmin] md:py-[0.05vmin] text-[10px] md:text-[0.7vmin] font-bold transition-all ${thisVoted
                                    ? "border-emerald-500/50 bg-emerald-500/25 text-emerald-300"
                                    : "border-white/10 bg-white/[0.03] text-gray-400 hover:border-white/30 hover:text-white"
                                  }`}
                                title={`${voter.name}: ${thisVoted ? "Voted (click to remove)" : "Click to vote"} (1 vote per player)`}
                              >
                                <span
                                  className="h-1.5 w-1.5 md:h-[0.45vmin] md:w-[0.45vmin] rounded-full"
                                  style={{ backgroundColor: voter.color }}
                                />
                                <span>{voter.name}</span>
                                <span>{thisVoted ? "✓" : "+"}</span>
                              </span>
                            );
                          })}
                        </div>
                      ) : player.inJail ? (
                        <span className="text-[10px] md:text-[0.9vmin] text-amber-400">🔒 JAIL</span>
                      ) : null}
                    </div>
                  </div>

                  {/* Right side: In Vote Kick mode, show vote count & button; otherwise show money */}
                  {isVoteKickOpen && isTarget ? (
                    <div className="flex items-center gap-1.5 md:gap-[0.7vmin]">
                      <span
                        className={`text-xs md:text-[1.35vmin] font-black ${votes > 0 ? "text-purple-300" : "text-gray-400"
                          }`}
                      >
                        {votes}/{totalOthers}
                      </span>

                      {currentPlayer && currentPlayer.id !== player.id && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePlayerKickVote(player.id, currentPlayer.id);
                          }}
                          className={`flex items-center justify-center min-h-[36px] px-2.5 py-1.5 md:px-[0.85vmin] md:py-[0.35vmin] rounded-md md:rounded-[0.65vmin] text-[10px] md:text-[0.9vmin] font-black uppercase transition-all hover:scale-105 active:scale-95 cursor-pointer ${hasCurrentVoted
                              ? "border border-emerald-500/60 bg-emerald-500/25 text-emerald-300 hover:border-red-500/50 hover:bg-red-500/20 hover:text-red-300"
                              : "border border-white/20 bg-gradient-to-r from-indigo-600 to-purple-600 text-white shadow-md"
                            }`}
                          title={hasCurrentVoted ? "Click to remove your vote" : `Vote to kick ${player.name}`}
                        >
                          {hasCurrentVoted ? "✓ Voted" : "+ Vote"}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div
                      className={`flex items-center gap-1 md:gap-[0.4vmin] rounded-lg md:rounded-[0.9vmin] border px-2.5 py-1 md:px-[1.1vmin] md:py-[0.45vmin] shadow-md transition-all ${isVoteKickOpen && isSelf
                          ? "border-white/10 bg-white/[0.02] text-gray-500"
                          : player.isCurrentPlayer
                            ? "border-emerald-400/70 bg-[#062418] text-emerald-300 shadow-[0_0_1.4vmin_rgba(16,185,129,0.45)]"
                            : "border-emerald-500/40 bg-[#091b14] text-emerald-300"
                        }`}
                    >
                      <span className="text-xs md:text-[1.35vmin] leading-none">💵</span>
                      <span className="text-xs sm:text-sm md:text-[1.85vmin] font-black tracking-tight drop-shadow">
                        ${player.money.toLocaleString()}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
              </div>
            </>
          )}

          {selectedPlayerId &&
            (() => {
              const selectedPlayer = players.find((p) => p.id === selectedPlayerId);
              if (!selectedPlayer) return null;
              const ownedCount = BOARD_TILES.filter((t) => propertyOwnership[t.id] === selectedPlayer.id).length;

              return (
                <div className="mt-[1.3vmin] flex items-center justify-between rounded-[1vmin] border border-white/10 bg-white/[0.05] px-[1vmin] py-[0.9vmin]">
                  <div className="flex min-w-0 items-center gap-[0.6vmin]">
                    <span className="h-[1vmin] w-[1vmin] shrink-0 rounded-full" style={{ backgroundColor: selectedPlayer.color }} />
                    <span className="truncate text-[1.1vmin] font-semibold text-gray-200">
                      {ownedCount > 0
                        ? `Highlighting ${selectedPlayer.name || `Player ${selectedPlayer.id}`}'s ${ownedCount} propert${ownedCount === 1 ? "y" : "ies"} on the board`
                        : `${selectedPlayer.name || `Player ${selectedPlayer.id}`} doesn't own any properties yet`}
                    </span>
                  </div>
                  <button
                    onClick={() => setSelectedPlayerId(null)}
                    title="Clear selection"
                    className="ml-[0.6vmin] flex h-[1.8vmin] w-[1.8vmin] shrink-0 items-center justify-center rounded-full text-[1.3vmin] leading-none text-gray-400 hover:bg-white/10 hover:text-white"
                  >
                    ✕
                  </button>
                </div>
              );
            })()}

          {/* ================= SMALL BOX: PLAYER ACTIONS (VOTE KICK & BANKRUPT) ================= */}
          {isGameStarted && (
            <div className="mt-2 md:mt-[1.2vmin] rounded-xl md:rounded-[1vmin] border border-white/10 bg-white/[0.03] p-2.5 md:p-[0.9vmin] shadow-sm">
              <div className="mb-1.5 md:mb-[0.7vmin] flex items-center justify-between px-1 md:px-[0.2vmin]">
                <span className="text-[11px] md:text-[1.05vmin] font-bold uppercase tracking-wider text-gray-400">
                  Player Actions
                </span>
                <span className="text-[11px] md:text-[0.9vmin] font-medium text-gray-400">
                  Turn:{" "}
                  <span className="font-bold" style={{ color: currentPlayer?.color }}>
                    {currentPlayer?.name || `Player ${currentPlayer?.id}`}
                  </span>
                </span>
              </div>

              <div className="flex items-center justify-between px-1 md:px-[0.3vmin] gap-2 md:gap-0">
                {/* Left Button: Vote Kick (same design and color as Roll Dice) */}
                <button
                  onClick={() => setIsVoteKickOpen((prev) => !prev)}
                  disabled={alivePlayers.length < 3}
                  className={`flex-1 md:flex-initial flex items-center justify-center gap-1 md:gap-[0.4vmin] min-h-[44px] rounded-xl md:rounded-[0.9vmin] border border-white/20 bg-gradient-to-r from-indigo-600 to-purple-600 px-3.5 py-2.5 md:px-[1.2vmin] md:py-[0.75vmin] text-xs sm:text-sm md:text-[1.1vmin] font-black uppercase text-white shadow-lg transition hover:scale-[1.03] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer ${isVoteKickOpen ? "ring-2 ring-purple-300 shadow-[0_0_1.2vmin_rgba(168,85,247,0.4)]" : ""
                    }`}
                  title={alivePlayers.length < 3 ? "Vote kick needs at least 3 active players" : isVoteKickOpen ? "Click to close Vote Kick mode" : "Click to vote kick players in the panel above"}
                >
                  <span className="text-sm md:text-[1.2vmin]">🗳️</span>
                  <span>Vote Kick</span>
                </button>

                {/* Right Button: Bankrupt (red, but same design as Roll Dice) */}
                <button
                  onClick={() => {
                    if (currentPlayer && !currentPlayer.isBankrupt) {
                      setBankruptCandidateId(currentPlayer.id);
                      setShowBankruptModal(true);
                    }
                  }}
                  disabled={!currentPlayer || currentPlayer.isBankrupt}
                  className="flex-1 md:flex-initial flex items-center justify-center gap-1 md:gap-[0.4vmin] min-h-[44px] rounded-xl md:rounded-[0.9vmin] border border-white/20 bg-gradient-to-r from-red-600 to-rose-600 px-3.5 py-2.5 md:px-[1.2vmin] md:py-[0.75vmin] text-xs sm:text-sm md:text-[1.1vmin] font-black uppercase text-white shadow-lg transition hover:scale-[1.03] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                  title="Whoever clicks this gets out (surrender/bankrupt)"
                >
                  <span className="text-sm md:text-[1.2vmin]">🏳️</span>
                  <span>Bankrupt</span>
                </button>
              </div>
            </div>
          )}

          {/* ================= TRADE PANEL (BETWEEN PLAYER ACTIONS & SETTINGS) ================= */}
          {isGameStarted && enableTrading && (
            <div className="mt-2 md:mt-[1.2vmin] rounded-xl md:rounded-[1.2vmin] border-2 border-indigo-500/35 bg-[#141024] p-2.5 md:p-[1.1vmin] shadow-[0_0_2vmin_rgba(99,102,241,0.15)] transition-all">
              <div className="mb-1.5 md:mb-[0.7vmin] flex items-center justify-between px-1 md:px-[0.2vmin]">
                <div className="flex items-center gap-1.5 md:gap-[0.6vmin]">
                  <span className="text-xs md:text-[1.15vmin] font-black uppercase tracking-wider text-white flex items-center gap-1 md:gap-[0.4vmin]">
                    <span>🤝</span>
                    <span>Active Trades</span>
                  </span>
                  {trades.filter((t) => t.status === "pending").length > 0 && (
                    <span className="rounded-full border border-emerald-400/60 bg-emerald-500/20 px-2 py-0.5 md:px-[0.6vmin] md:py-[0.1vmin] text-[10px] md:text-[0.8vmin] font-black uppercase text-emerald-300 animate-pulse">
                      {trades.filter((t) => t.status === "pending").length} active
                    </span>
                  )}
                </div>
                <button
                  onClick={() => openCreateTradeModal()}
                  disabled={alivePlayers.length <= 1 || !enableTrading}
                  className="flex items-center gap-1 md:gap-[0.4vmin] min-h-[36px] rounded-lg md:rounded-[0.8vmin] border border-purple-400/40 bg-gradient-to-r from-purple-600 to-indigo-600 px-3 py-1.5 md:px-[1vmin] md:py-[0.5vmin] text-xs md:text-[1.05vmin] font-black uppercase tracking-wide text-white shadow transition hover:scale-[1.03] hover:brightness-110 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                  title={enableTrading ? "Propose a new trade offer" : "Trading is disabled in this game"}
                >
                  <span>+ Propose</span>
                </button>
              </div>

              {/* Active Trades List */}
              {(() => {
                const pendingTrades = trades.filter((t) => t.status === "pending");
                if (pendingTrades.length === 0) {
                  return (
                    <div className="rounded-lg md:rounded-[0.9vmin] border border-white/5 bg-black/25 py-2.5 md:py-[1vmin] px-2 md:px-[0.8vmin] text-center">
                      <p className="text-xs md:text-[1.05vmin] text-gray-400 font-medium">No active trade offers.</p>
                      <button
                        onClick={() => openCreateTradeModal()}
                        disabled={alivePlayers.length <= 1 || !enableTrading}
                        className="mt-1 md:mt-[0.4vmin] text-xs md:text-[1vmin] font-black text-purple-300 hover:text-purple-200 underline decoration-purple-400/50 cursor-pointer disabled:opacity-40"
                      >
                        {enableTrading ? "Start a trade offer" : "Trading is disabled"}
                      </button>
                    </div>
                  );
                }

                return (
                  <div className="flex flex-col gap-2 md:gap-[0.7vmin] max-h-48 md:max-h-[18vmin] overflow-y-auto pr-1 md:pr-[0.3vmin]">
                    {pendingTrades.map((trade) => {
                      const initiator = players.find((p) => p.id === trade.initiatorId);
                      const target = players.find((p) => p.id === trade.targetId);
                      const isRecipient = currentPlayer?.id === trade.targetId;
                      const isSender = currentPlayer?.id === trade.initiatorId;

                      return (
                        <div
                          key={trade.id}
                          className={`rounded-lg md:rounded-[0.9vmin] border p-2 md:p-[0.8vmin] transition-all flex flex-col gap-1.5 md:gap-[0.5vmin] ${isRecipient
                              ? "border-emerald-500/50 bg-[#0c1f17] shadow-[0_0_1.2vmin_rgba(16,185,129,0.2)]"
                              : isSender
                                ? "border-amber-500/40 bg-[#1c1810]"
                                : "border-purple-500/30 bg-[#141026]"
                            }`}
                        >
                          <div className="flex items-center justify-between text-xs md:text-[1vmin]">
                            <div className="flex items-center gap-1.5 md:gap-[0.5vmin] truncate">
                              <span className="font-black truncate max-w-[100px] md:max-w-[8vmin]" style={{ color: initiator?.color }}>
                                {initiator?.name || `P${trade.initiatorId}`}
                              </span>
                              <span className="text-gray-400 text-xs md:text-[0.9vmin]">⇄</span>
                              <span className="font-black truncate max-w-[100px] md:max-w-[8vmin]" style={{ color: target?.color }}>
                                {target?.name || `P${trade.targetId}`}
                              </span>
                            </div>
                            <span
                              className={`rounded-full px-2 py-0.5 md:px-[0.7vmin] md:py-[0.15vmin] text-[10px] md:text-[0.8vmin] font-black uppercase tracking-wider ${isRecipient
                                  ? "bg-emerald-500/20 text-emerald-300 border border-emerald-400/60 animate-pulse"
                                  : isSender
                                    ? "bg-amber-500/20 text-amber-300 border border-amber-400/50"
                                    : "bg-purple-500/20 text-purple-300 border border-purple-400/40"
                                }`}
                            >
                              {isRecipient ? "📩 Action Needed" : isSender ? "⏳ Sent" : "👀 Public"}
                            </span>
                          </div>

                          <div className="flex items-center justify-between text-[11px] md:text-[0.95vmin] text-gray-300 bg-black/30 rounded-md md:rounded-[0.6vmin] px-2 py-1 md:px-[0.7vmin] md:py-[0.35vmin]">
                            <span>
                              Gives: <span className="font-black text-white">${trade.initiatorMoney}</span>
                              {trade.initiatorPropertyIds.length > 0 && ` +${trade.initiatorPropertyIds.length} prop`}
                            </span>
                            <span>
                              Asks: <span className="font-black text-white">${trade.targetMoney}</span>
                              {trade.targetPropertyIds.length > 0 && ` +${trade.targetPropertyIds.length} prop`}
                            </span>
                          </div>

                          <button
                            onClick={() => {
                              setSelectedTradeId(trade.id);
                              setActiveTradeModal("view");
                            }}
                            className={`w-full flex items-center justify-center min-h-[40px] rounded-lg md:rounded-[0.6vmin] py-2 md:py-[0.5vmin] text-xs md:text-[1vmin] font-black uppercase tracking-wider transition hover:brightness-110 active:scale-95 cursor-pointer ${isRecipient
                                ? "bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-[0_0_1vmin_rgba(16,185,129,0.3)]"
                                : isSender
                                  ? "bg-gradient-to-r from-amber-600 to-orange-600 text-white"
                                  : "bg-white/10 hover:bg-white/20 text-gray-200"
                              }`}
                          >
                            {isRecipient ? "Review & Negotiate ➔" : isSender ? "View / Cancel ➔" : "View Details ➔"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}

          {/* ================= SOUND SETTINGS (ONLY BEFORE GAME START) ================= */}
          {!isGameStarted && (
            <div className="mt-2 md:mt-[1.4vmin] shrink-0 rounded-xl md:rounded-[1.4vmin] border border-purple-500/30 bg-[#120d1d] p-3 md:p-[1.4vmin] shadow-[0_0_1.6vmin_rgba(139,92,246,0.15)]">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 md:gap-[0.7vmin]">
                  <span className="text-base md:text-[1.7vmin]">{soundSettings.muted ? "🔇" : "🔊"}</span>
                  <span className="text-xs sm:text-sm md:text-[1.45vmin] font-black uppercase tracking-[0.16em] text-purple-100">
                    Sound
                  </span>
                </div>
                <button
                  type="button"
                  onClick={toggleSound}
                  aria-pressed={soundSettings.muted}
                  className={`rounded-lg md:rounded-[0.6vmin] border px-2.5 py-1 md:px-[1vmin] md:py-[0.4vmin] text-[11px] md:text-[1.1vmin] font-black uppercase tracking-wider cursor-pointer transition active:scale-95 ${
                    soundSettings.muted
                      ? "border-red-400/50 bg-red-500/15 text-red-200"
                      : "border-emerald-400/50 bg-emerald-500/15 text-emerald-200"
                  }`}
                >
                  {soundSettings.muted ? "Muted" : "On"}
                </button>
              </div>
              {([
                { id: "sfx", label: "Sound effects", value: soundSettings.sfxVolume, key: "sfxVolume" as const },
                { id: "music", label: "Music", value: soundSettings.musicVolume, key: "musicVolume" as const },
              ]).map((row) => (
                <div key={row.id} className={`mt-2 md:mt-[0.9vmin] ${soundSettings.muted ? "opacity-40" : ""}`}>
                  <div className="flex items-center justify-between text-[11px] md:text-[1.1vmin] font-bold uppercase tracking-wider text-gray-300">
                    <label htmlFor={`volume-${row.id}`}>{row.label}</label>
                    <span className="font-mono text-purple-200">{Math.round(row.value * 100)}%</span>
                  </div>
                  <input
                    id={`volume-${row.id}`}
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(row.value * 100)}
                    disabled={soundSettings.muted}
                    onChange={(e) => setSoundSettings({ [row.key]: Number(e.target.value) / 100 })}
                    onPointerUp={() => {
                      if (row.id === "sfx") playSfx("bid");
                    }}
                    className="mt-1 h-1.5 w-full cursor-pointer accent-purple-400 disabled:cursor-not-allowed"
                  />
                </div>
              ))}
            </div>
          )}

          {/* ================= SETTINGS PANEL (ONLY IN SIDEBAR BEFORE GAME START) ================= */}
          {!isGameStarted && (
            <div className="mt-2 md:mt-[1.4vmin] flex flex-1 min-h-0 flex-col justify-between rounded-xl md:rounded-[1.4vmin] border-2 border-cyan-500/40 bg-[#0d1b22] p-3 md:p-[1.6vmin] shadow-[0_0_2vmin_rgba(34,211,238,0.18),0_1vmin_2vmin_rgba(0,0,0,0.4)]">
              {/* Header */}
              <div className="shrink-0 flex items-center justify-between border-b border-cyan-500/25 pb-2 md:pb-[1.1vmin]">
                <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                  <span className="text-base md:text-[1.9vmin]">⚙️</span>
                  <span className="text-sm md:text-[1.7vmin] font-black uppercase tracking-[0.16em] text-cyan-100 whitespace-nowrap">
                    GAME SETTINGS
                  </span>
                </div>
                <span className="rounded md:rounded-[0.5vmin] border border-cyan-400/50 bg-cyan-500/15 px-2 py-0.5 md:px-[1vmin] md:py-[0.35vmin] text-[11px] md:text-[1.1vmin] font-extrabold uppercase tracking-[0.14em] text-cyan-200">
                  {roomId && roomRole !== "host" ? "Host Only" : "Editable"}
                </span>
              </div>

              {/* Scrollable Game Settings content area */}
              <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col gap-3 md:gap-[1.6vmin] py-2 md:py-[1.2vmin] pr-1">
                {/* Setting: MAX players (2 to 6). A ceiling, not a headcount —
                    the game starts with however many have joined (2+), up to this. */}
                <div className="flex flex-col gap-1.5 md:gap-[0.8vmin]">
                  <div className="flex items-center justify-between">
                    <span className="text-xs sm:text-[13px] md:text-[1.35vmin] font-bold uppercase tracking-[0.12em] text-cyan-300">
                      Max Players
                    </span>
                    <span className="text-xs sm:text-sm md:text-[1.45vmin] font-bold text-slate-100">
                      {players.filter((p) => p.hasSeat).length} / {maxPlayers}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1.5 md:gap-[0.6vmin]">
                    {[2, 3, 4, 5, 6].map((count) => {
                      const isActive = maxPlayers === count;
                      return (
                        <button
                          key={count}
                          onClick={() => handlePlayerCountChange(count)}
                          disabled={isGameStarted || (Boolean(roomId) && roomRole !== "host")}
                          className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2 md:py-[0.8vmin] text-xs sm:text-sm md:text-[1.35vmin] font-bold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${isActive
                              ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                              : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/70 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                            }`}
                          title={`Allow up to ${count} players`}
                        >
                          {count}P
                        </button>
                      );
                    })}
                  </div>
                  <span className="text-[11px] md:text-[1.05vmin] font-medium text-gray-400">
                    Start with any number from 2 up to {maxPlayers}.
                  </span>
                </div>

                {/* Setting 1: Starting Cash */}
                <div className="flex flex-col gap-1.5 md:gap-[0.8vmin]">
                  <div className="flex items-center justify-between">
                    <span className="text-xs sm:text-[13px] md:text-[1.35vmin] font-bold uppercase tracking-[0.12em] text-cyan-300">
                      Starting Cash
                    </span>
                    <span className="text-xs sm:text-sm md:text-[1.55vmin] font-black text-emerald-300 drop-shadow-[0_0_0.7vmin_rgba(16,185,129,0.7)]">
                      ${startingCash.toLocaleString()}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5 md:gap-[0.6vmin]">
                    {[1500, 2000, 2500, 3000].map((cash) => (
                      <button
                        key={cash}
                        onClick={() => handleStartingCashChange(cash)}
                        disabled={isGameStarted || (Boolean(roomId) && roomRole !== "host")}
                        className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2 md:py-[0.9vmin] text-xs sm:text-sm md:text-[1.35vmin] font-bold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${startingCash === cash
                            ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                            : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/70 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                          }`}
                        title={`Set starting cash to $${cash.toLocaleString()}`}
                      >
                        ${cash >= 1000 ? `${cash / 1000}k` : cash}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Setting 2: START Bonus (Pass / Land) */}
                <div className="flex flex-col gap-1.5 md:gap-[0.8vmin]">
                  <div className="flex items-center justify-between">
                    <span className="text-xs sm:text-[13px] md:text-[1.35vmin] font-bold uppercase tracking-[0.12em] text-cyan-300">
                      START Bonus
                    </span>
                    <span className="text-xs sm:text-[13px] md:text-[1.4vmin] font-medium text-slate-300">
                      Pass <span className="text-xs sm:text-sm md:text-[1.5vmin] font-black text-emerald-300 drop-shadow-[0_0_0.7vmin_rgba(16,185,129,0.7)]">+${passStartBonus}</span> / Land{" "}
                      <span className="text-xs sm:text-sm md:text-[1.5vmin] font-black text-emerald-300 drop-shadow-[0_0_0.7vmin_rgba(16,185,129,0.7)]">+${landStartBonus}</span>
                    </span>
                  </div>
                  <div className="flex flex-col gap-1.5 md:gap-[0.8vmin]">
                    {/* Pass Bonus */}
                    <div className="flex flex-col gap-1 md:gap-[0.4vmin]">
                      <label className="text-[12px] md:text-[1.15vmin] font-semibold text-cyan-200/80">Pass Bonus</label>
                      <div className="flex items-center justify-center gap-2 md:gap-[0.8vmin]">
                        <button
                          onClick={() => handlePassBonusChange(Math.max(0, passStartBonus - 50))}
                          disabled={isGameStarted || (Boolean(roomId) && roomRole !== "host") || passStartBonus === 0}
                          className="flex items-center justify-center w-11 h-11 md:w-[3.3vmin] md:h-[3.3vmin] rounded-lg md:rounded-[0.5vmin] border border-cyan-500/30 bg-cyan-500/10 text-xs sm:text-sm md:text-[1.3vmin] font-bold text-cyan-200 transition-colors hover:border-cyan-400 hover:bg-cyan-500/25 hover:text-white active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                          title="Decrease by $50"
                        >
                          ◀
                        </button>
                        <div className="flex-1 min-h-[44px] flex items-center justify-center text-center rounded-lg md:rounded-[0.5vmin] border border-cyan-500/30 bg-cyan-500/10 py-1 px-2 md:py-[0.55vmin] md:px-[1vmin]">
                          <span className="text-xs sm:text-sm md:text-[1.6vmin] font-black text-emerald-300">+${passStartBonus}</span>
                        </div>
                        <button
                          onClick={() => handlePassBonusChange(passStartBonus + 50)}
                          disabled={isGameStarted || (Boolean(roomId) && roomRole !== "host")}
                          className="flex items-center justify-center w-11 h-11 md:w-[3.3vmin] md:h-[3.3vmin] rounded-lg md:rounded-[0.5vmin] border border-cyan-500/30 bg-cyan-500/10 text-xs sm:text-sm md:text-[1.3vmin] font-bold text-cyan-200 transition-colors hover:border-cyan-400 hover:bg-cyan-500/25 hover:text-white active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                          title="Increase by $50"
                        >
                          ▶
                        </button>
                      </div>
                    </div>

                    {/* Land Bonus */}
                    <div className="flex flex-col gap-1 md:gap-[0.4vmin]">
                      <label className="text-[12px] md:text-[1.15vmin] font-semibold text-cyan-200/80">Land Bonus</label>
                      <div className="flex items-center justify-center gap-2 md:gap-[0.8vmin]">
                        <button
                          onClick={() => handleLandBonusChange(Math.max(0, landStartBonus - 50))}
                          disabled={isGameStarted || (Boolean(roomId) && roomRole !== "host") || landStartBonus === 0}
                          className="flex items-center justify-center w-11 h-11 md:w-[3.3vmin] md:h-[3.3vmin] rounded-lg md:rounded-[0.5vmin] border border-cyan-500/30 bg-cyan-500/10 text-xs sm:text-sm md:text-[1.3vmin] font-bold text-cyan-200 transition-colors hover:border-cyan-400 hover:bg-cyan-500/25 hover:text-white active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                          title="Decrease by $50"
                        >
                          ◀
                        </button>
                        <div className="flex-1 min-h-[44px] flex items-center justify-center text-center rounded-lg md:rounded-[0.5vmin] border border-cyan-500/30 bg-cyan-500/10 py-1 px-2 md:py-[0.55vmin] md:px-[1vmin]">
                          <span className="text-xs sm:text-sm md:text-[1.6vmin] font-black text-emerald-300">+${landStartBonus}</span>
                        </div>
                        <button
                          onClick={() => handleLandBonusChange(landStartBonus + 50)}
                          disabled={isGameStarted || (Boolean(roomId) && roomRole !== "host")}
                          className="flex items-center justify-center w-11 h-11 md:w-[3.3vmin] md:h-[3.3vmin] rounded-lg md:rounded-[0.5vmin] border border-cyan-500/30 bg-cyan-500/10 text-xs sm:text-sm md:text-[1.3vmin] font-bold text-cyan-200 transition-colors hover:border-cyan-400 hover:bg-cyan-500/25 hover:text-white active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                          title="Increase by $50"
                        >
                          ▶
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Quick Presets */}
                  <div className="grid grid-cols-3 gap-1.5 md:gap-[0.6vmin] mt-1 md:mt-[0.4vmin]">
                    {[
                      { label: "Standard", pass: 200, land: 300 },
                      { label: "Boosted", pass: 300, land: 450 },
                      { label: "High", pass: 400, land: 600 },
                    ].map((preset) => {
                      const isActive = passStartBonus === preset.pass && landStartBonus === preset.land;
                      return (
                        <button
                          key={preset.label}
                          onClick={() => handleBonusPresetChange(preset.pass, preset.land)}
                          disabled={isGameStarted || (Boolean(roomId) && roomRole !== "host")}
                          className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.5vmin] border py-1.5 px-1 md:py-[0.55vmin] text-xs sm:text-sm md:text-[1.15vmin] font-semibold transition-colors cursor-pointer active:scale-95 ${isActive
                              ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                              : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/70 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                            } disabled:opacity-40 disabled:cursor-not-allowed`}
                          title={`${preset.label} (Pass: +$${preset.pass}, Land: +$${preset.land})`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Setting 3: Movement Speed */}
                <div className="flex flex-col gap-1 md:gap-[0.6vmin]">
                  <span className="text-xs sm:text-[13px] md:text-[1.35vmin] font-bold uppercase tracking-[0.12em] text-cyan-300">
                    Game Speed
                  </span>
                  <div className="flex gap-1.5 md:gap-[0.5vmin]">
                    <button
                      onClick={() => updateRoomSettings({ fastMode: false })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2 md:py-[0.85vmin] text-xs sm:text-sm md:text-[1.3vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${!fastMode
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/70 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      Normal
                    </button>
                    <button
                      onClick={() => updateRoomSettings({ fastMode: true })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex-1 flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2 md:py-[0.85vmin] text-xs sm:text-sm md:text-[1.3vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${fastMode
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/70 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      Fast
                    </button>
                  </div>
                </div>

                {/* Setting 4: Rest House Mode */}
                <div className="flex flex-col gap-1 md:gap-[0.6vmin]">
                  <span className="text-xs sm:text-[13px] md:text-[1.35vmin] font-bold uppercase tracking-[0.12em] text-cyan-300">
                    Rest House Money
                  </span>
                  <div className="grid grid-cols-2 gap-1.5 md:gap-[0.6vmin]">
                    <button
                      onClick={() => updateRoomSettings({ restHouseMode: "pot" })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2 md:py-[0.85vmin] text-xs sm:text-sm md:text-[1.25vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${restHouseMode === "pot"
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/70 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      Collect Pot
                    </button>
                    <button
                      onClick={() => updateRoomSettings({ restHouseMode: "rest" })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2 md:py-[0.85vmin] text-xs sm:text-sm md:text-[1.25vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${restHouseMode === "rest"
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/70 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      Skip Turn
                    </button>
                  </div>
                  <span className="text-[11px] md:text-[1.1vmin] font-medium text-cyan-200/60">
                    {restHouseMode === "pot" ? "Money accumulates & pays out on landing" : "Player skips one turn, no money gained"}
                  </span>
                </div>

                {/* Setting 5: Game Rules Toggle */}
                <div className="flex flex-col gap-1.5 md:gap-[0.8vmin]">
                  <span className="text-xs sm:text-[13px] md:text-[1.35vmin] font-bold uppercase tracking-[0.12em] text-cyan-300">
                    Game Rules
                  </span>
                  <div className="grid grid-cols-2 gap-2 md:gap-[0.6vmin]">
                    {/* Movement Cards */}
                    <button
                      onClick={() => updateRoomSettings({ enableMovementCards: !enableMovementCards })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2.5 px-2 md:py-[0.8vmin] md:px-[0.8vmin] text-xs sm:text-sm md:text-[1.2vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${enableMovementCards
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/60 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      {enableMovementCards ? "Cards: On" : "Cards: Off"}
                    </button>

                    {/* Trading */}
                    <button
                      onClick={() => updateRoomSettings({ enableTrading: !enableTrading })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2.5 px-2 md:py-[0.8vmin] md:px-[0.8vmin] text-xs sm:text-sm md:text-[1.2vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${enableTrading
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/60 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      {enableTrading ? "Trading: On" : "Trading: Off"}
                    </button>

                    {/* Mortgage */}
                    <button
                      onClick={() => updateRoomSettings({ enableMortgage: !enableMortgage })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2.5 px-2 md:py-[0.8vmin] md:px-[0.8vmin] text-xs sm:text-sm md:text-[1.2vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${enableMortgage
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/60 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      {enableMortgage ? "Mortgage: On" : "Mortgage: Off"}
                    </button>

                    {/* Jail Rent */}
                    <button
                      onClick={() => updateRoomSettings({ jailCollectsRent: !jailCollectsRent })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2.5 px-2 md:py-[0.8vmin] md:px-[0.8vmin] text-xs sm:text-sm md:text-[1.2vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${jailCollectsRent
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/60 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      {jailCollectsRent ? "Jail Rent: On" : "Jail Rent: Off"}
                    </button>

                    {/* Auctions */}
                    <button
                      onClick={() => updateRoomSettings({ enableAuction: !enableAuction })}
                      disabled={isGameStarted || roomRole === "guest"}
                      className={`flex items-center justify-center min-h-[44px] rounded-lg md:rounded-[0.6vmin] border py-2.5 px-2 md:py-[0.8vmin] md:px-[0.8vmin] text-xs sm:text-sm md:text-[1.2vmin] font-semibold transition-colors cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${enableAuction
                          ? "border-cyan-400 bg-cyan-600/40 text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.75),inset_0_0_1vmin_rgba(34,211,238,0.35)]"
                          : "border-cyan-500/25 bg-white/[0.03] text-cyan-100/60 hover:border-cyan-400/70 hover:bg-cyan-500/15 hover:text-white"
                        }`}
                    >
                      {enableAuction ? "Auctions: On" : "Auctions: Off"}
                    </button>
                  </div>
                </div>
              </div>

              {/* Start Game Controls (Host-only in multiplayer) */}
              {(() => {
                const seated = players.filter((p) => (roomId ? p.hasSeat : (p.hasSeat || p.name.trim()))).length;
                const startControls = computeStartGameControls({
                  roomId,
                  roomRole,
                  isGameStarted,
                  seatedCount: seated,
                  isStarting: isStartingGame,
                });
                return (
                  <div className="shrink-0 mt-auto border-t border-cyan-500/25 pt-2 md:pt-[1.1vmin] pr-12 md:pr-0">
                    {startControls.isGuest ? (
                      <div className="flex flex-col gap-1.5">
                        <div className="rounded-xl md:rounded-[0.8vmin] border border-cyan-500/30 bg-cyan-950/40 px-3 py-2.5 text-center text-xs sm:text-sm md:text-[1.25vmin] font-bold uppercase tracking-wider text-cyan-200">
                          ⏳ {startControls.waitingMessage}
                        </div>
                        <button
                          type="button"
                          disabled
                          className="flex w-full items-center justify-center gap-2 md:gap-[0.8vmin] min-h-[44px] rounded-xl md:rounded-[0.8vmin] border border-white/10 bg-white/5 py-2.5 md:py-[1vmin] text-xs sm:text-sm md:text-[1.3vmin] font-black uppercase tracking-[0.14em] text-gray-400 opacity-50 cursor-not-allowed"
                          title="Only the host can start the game"
                        >
                          <span className="text-sm md:text-[1.4vmin]">🔒</span>
                          <span>Host Starts Game</span>
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1">
                        <button
                          type="button"
                          onClick={handleStartGame}
                          disabled={startControls.isDisabled}
                          className="flex w-full items-center justify-center gap-2 md:gap-[0.8vmin] min-h-[48px] rounded-xl md:rounded-[0.8vmin] border border-cyan-300/60 bg-gradient-to-r from-cyan-600 to-teal-600 py-3 md:py-[1.25vmin] text-xs sm:text-sm md:text-[1.4vmin] font-black uppercase tracking-[0.14em] text-white shadow-[0_0_2vmin_rgba(34,211,238,0.55)] transition-all hover:brightness-110 hover:shadow-[0_0_2.8vmin_rgba(34,211,238,0.85)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:brightness-100 cursor-pointer"
                        >
                          <span className="text-sm md:text-[1.5vmin]">▶</span>
                          <span>{startControls.buttonLabel}</span>
                        </button>
                        {startControls.waitingMessage && (
                          <p className="text-center text-[11px] md:text-[1.05vmin] font-medium text-cyan-200/75">
                            {startControls.waitingMessage}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      </div>

          {/* ================= FLOATING SETTINGS ICON (WHEN GAME IS STARTED) ================= */}
          {isGameStarted && (
            <>
              <button
                onClick={() => setIsSettingsExpanded(true)}
                className="fixed bottom-4 left-4 md:bottom-[2.5vmin] md:left-[2.5vmin] z-[150] flex h-12 w-12 md:h-[5.5vmin] md:w-[5.5vmin] items-center justify-center rounded-full border-2 border-cyan-400/70 bg-[#0e2b33] text-lg md:text-[2.2vmin] text-cyan-100 shadow-[0_0_2vmin_rgba(34,211,238,0.5)] transition-all hover:border-cyan-300 hover:shadow-[0_0_3vmin_rgba(34,211,238,0.85)] active:scale-95 cursor-pointer"
                title="Open Locked Game Settings"
              >
                ⚙️
                <span className="absolute -top-1 -right-1 md:-top-[0.3vmin] md:-right-[0.3vmin] flex h-5 w-5 md:h-[2vmin] md:w-[2vmin] items-center justify-center rounded-full border-cyan-400/60 bg-[#0e2b33] text-[10px] md:text-[0.9vmin] font-bold text-cyan-200">
                  🔒
                </span>
              </button>

              {/* Settings Overlay Popover */}
              {isSettingsExpanded && (
                <div
                  className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 p-2 sm:p-3 md:p-[2vmin] backdrop-blur-sm overflow-y-auto"
                  onClick={() => setIsSettingsExpanded(false)}
                >
                  <div
                    className="relative flex max-h-[92dvh] w-full max-w-[440px] md:w-[50vmin] flex-col overflow-hidden rounded-2xl md:rounded-[1.6vmin] border-2 border-cyan-500/50 bg-[#0d1b22] p-4 sm:p-5 md:p-[2.4vmin] text-white shadow-[0_0_3.5vmin_rgba(34,211,238,0.45),0_1.5vmin_3vmin_rgba(0,0,0,0.55)] my-auto"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center justify-between border-b border-cyan-500/25 pb-3 md:pb-[1.4vmin] mb-3 md:mb-[1.8vmin]">
                      <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                        <span className="text-lg md:text-[1.9vmin]">⚙</span>
                        <span className="text-sm md:text-[1.7vmin] font-black uppercase tracking-[0.16em] text-cyan-100 whitespace-nowrap">Game Settings</span>
                        <span className="ml-1 md:ml-[0.6vmin] rounded-md md:rounded-[0.5vmin] border border-cyan-400/50 bg-cyan-500/15 px-2 py-0.5 md:px-[1vmin] md:py-[0.3vmin] text-[11px] md:text-[1.1vmin] font-extrabold uppercase tracking-[0.14em] text-cyan-200">
                          Locked
                        </span>
                      </div>
                      <button
                        onClick={() => setIsSettingsExpanded(false)}
                        aria-label="Close settings"
                        className="flex h-9 w-9 md:h-[3.2vmin] md:w-[3.2vmin] items-center justify-center rounded-full bg-cyan-500/15 text-xs md:text-[1.4vmin] text-cyan-200 transition-colors hover:bg-cyan-500/30 hover:text-white cursor-pointer"
                        title="Close"
                      >
                        ✕
                      </button>
                    </div>

                    {/* Settings list (Read Only) */}
                    <div className="flex flex-col gap-2.5 md:gap-[1.4vmin] overflow-y-auto max-h-[60vh] pr-1 md:pr-[1vmin]">
                      <div className="flex items-center justify-between rounded-xl md:rounded-[1vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2.5 md:p-[1.2vmin]">
                        <span className="text-xs sm:text-[13px] md:text-[1.3vmin] font-semibold text-cyan-200/80">Number of Players</span>
                        <span className="text-xs sm:text-sm md:text-[1.4vmin] font-bold text-cyan-100">{players.length}</span>
                      </div>
                      <div className="flex items-center justify-between rounded-xl md:rounded-[1vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2.5 md:p-[1.2vmin]">
                        <span className="text-xs sm:text-[13px] md:text-[1.3vmin] font-semibold text-cyan-200/80">Starting Cash</span>
                        <span className="text-xs sm:text-sm md:text-[1.45vmin] font-black text-emerald-300 drop-shadow-[0_0_0.7vmin_rgba(16,185,129,0.7)]">${startingCash.toLocaleString()}</span>
                      </div>
                      <div className="flex items-center justify-between rounded-xl md:rounded-[1vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2.5 md:p-[1.2vmin]">
                        <span className="text-xs sm:text-[13px] md:text-[1.3vmin] font-semibold text-cyan-200/80">START Pass / Land Bonus</span>
                        <span className="text-xs sm:text-sm md:text-[1.45vmin] font-black text-emerald-300 drop-shadow-[0_0_0.7vmin_rgba(16,185,129,0.7)]">+${passStartBonus} / +${landStartBonus}</span>
                      </div>
                      <div className="flex items-center justify-between rounded-xl md:rounded-[1vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2.5 md:p-[1.2vmin]">
                        <span className="text-xs sm:text-[13px] md:text-[1.3vmin] font-semibold text-cyan-200/80">Game Speed</span>
                        <span className="text-xs sm:text-sm md:text-[1.4vmin] font-bold text-cyan-100">{fastMode ? "Fast" : "Normal"}</span>
                      </div>
                      <div className="flex items-center justify-between rounded-xl md:rounded-[1vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2.5 md:p-[1.2vmin]">
                        <span className="text-xs sm:text-[13px] md:text-[1.3vmin] font-semibold text-cyan-200/80">Rest House</span>
                        <span className="text-xs sm:text-sm md:text-[1.4vmin] font-bold text-cyan-100">{restHouseMode === "pot" ? "Collect Pot" : "Skip Turn"}</span>
                      </div>
                      <div className="border-t border-cyan-500/25 pt-2 md:pt-[1vmin] mt-1 md:mt-[0.6vmin]">
                        <span className="text-xs sm:text-[13px] md:text-[1.3vmin] font-bold uppercase tracking-[0.12em] text-cyan-300 mb-2 md:mb-[0.8vmin] block">Game Rules</span>
                        <div className="grid grid-cols-2 gap-2 md:gap-[0.8vmin]">
                          <div className="flex items-center gap-1.5 md:gap-[0.6vmin] rounded-lg md:rounded-[0.9vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2 md:p-[1vmin]">
                            <span className={`text-[12px] md:text-[1.15vmin] font-black ${enableMovementCards ? "text-emerald-300" : "text-cyan-300/50"}`}>{enableMovementCards ? "On" : "Off"}</span>
                            <span className="text-xs sm:text-[13px] md:text-[1.2vmin] font-medium text-cyan-100/80">Movement Cards</span>
                          </div>
                          <div className="flex items-center gap-1.5 md:gap-[0.6vmin] rounded-lg md:rounded-[0.9vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2 md:p-[1vmin]">
                            <span className={`text-[12px] md:text-[1.15vmin] font-black ${enableTrading ? "text-emerald-300" : "text-cyan-300/50"}`}>{enableTrading ? "On" : "Off"}</span>
                            <span className="text-xs sm:text-[13px] md:text-[1.2vmin] font-medium text-cyan-100/80">Trading</span>
                          </div>
                          <div className="flex items-center gap-1.5 md:gap-[0.6vmin] rounded-lg md:rounded-[0.9vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2 md:p-[1vmin]">
                            <span className={`text-[12px] md:text-[1.15vmin] font-black ${enableMortgage ? "text-emerald-300" : "text-cyan-300/50"}`}>{enableMortgage ? "On" : "Off"}</span>
                            <span className="text-xs sm:text-[13px] md:text-[1.2vmin] font-medium text-cyan-100/80">Mortgage</span>
                          </div>
                          <div className="flex items-center gap-1.5 md:gap-[0.6vmin] rounded-lg md:rounded-[0.9vmin] border border-cyan-500/25 bg-cyan-500/[0.07] p-2 md:p-[1vmin]">
                            <span className={`text-[12px] md:text-[1.15vmin] font-black ${jailCollectsRent ? "text-emerald-300" : "text-cyan-300/50"}`}>{jailCollectsRent ? "On" : "Off"}</span>
                            <span className="text-xs sm:text-[13px] md:text-[1.2vmin] font-medium text-cyan-100/80">Jail Rent</span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <button
                      onClick={() => setIsSettingsExpanded(false)}
                      className="mt-4 md:mt-[2.2vmin] w-full flex items-center justify-center min-h-[44px] rounded-xl md:rounded-[0.8vmin] border border-cyan-400/50 bg-gradient-to-r from-cyan-600 to-teal-600 py-2.5 px-4 md:py-[1.1vmin] text-xs sm:text-sm md:text-[1.3vmin] font-black uppercase tracking-[0.14em] text-white shadow-[0_0_1.6vmin_rgba(34,211,238,0.5)] transition-all hover:brightness-110 active:scale-95 cursor-pointer"
                    >
                      Close Settings
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {/* ================= FLOATING CHAT SYSTEM (BOTTOM RIGHT) ================= */}
          {Boolean(roomId) && (
            <>
              <button
                onClick={() => {
                  setIsChatOpen((prev) => !prev);
                  if (!isChatOpen) setUnreadChatCount(0);
                }}
                className="fixed bottom-4 right-4 md:bottom-[2.5vmin] md:right-[2.5vmin] z-[160] flex h-12 w-12 md:h-[5.5vmin] md:w-[5.5vmin] items-center justify-center rounded-full border-2 border-indigo-400/80 bg-gradient-to-br from-[#1e153b] via-[#140e2b] to-[#0d091d] text-lg md:text-[2.6vmin] shadow-[0_0_2.5vmin_rgba(99,102,241,0.5)] transition-all hover:scale-110 hover:border-cyan-300 hover:shadow-[0_0_3.5vmin_rgba(6,182,212,0.7)] active:scale-95 cursor-pointer"
                title="Open Player Chat"
                aria-label="Open Player Chat"
              >
            💬
            {!isChatOpen && unreadChatCount > 0 && (
              <span className="absolute -top-1 -right-1 md:-top-[0.4vmin] md:-right-[0.4vmin] flex h-5 w-5 md:h-[2.2vmin] md:w-[2.2vmin] items-center justify-center rounded-full bg-gradient-to-r from-red-500 to-rose-500 text-[10px] md:text-[1.1vmin] font-black text-white shadow-lg animate-bounce">
                {unreadChatCount > 9 ? "9+" : unreadChatCount}
              </span>
            )}
          </button>

          {/* Chat Window Popover */}
          {isChatOpen && (
            <div className="fixed inset-x-2 bottom-16 sm:inset-x-auto sm:right-4 sm:bottom-16 md:bottom-[9vmin] md:right-[2.5vmin] z-[180] flex h-[65dvh] sm:h-[480px] md:h-[54vmin] sm:w-[360px] md:w-[42vmin] flex-col overflow-hidden rounded-2xl md:rounded-[2vmin] border-2 border-indigo-500/50 bg-[#120c24] text-white shadow-[0_0_4.5vmin_rgba(99,102,241,0.45)] backdrop-blur-md">
              {/* Header */}
              <div className="flex items-center justify-between border-b border-indigo-500/30 bg-[#191133] px-3.5 py-2.5 md:px-[1.8vmin] md:py-[1.2vmin]">
                <div className="flex items-center gap-2 md:gap-[0.8vmin]">
                  <span className="text-base md:text-[2vmin]">💬</span>
                  <span className="text-xs sm:text-sm md:text-[1.65vmin] font-black uppercase tracking-wider text-white">Player Chat</span>
                  <span className="rounded-full bg-emerald-500/20 border border-emerald-400/50 px-2 py-0.5 md:px-[0.8vmin] md:py-[0.1vmin] text-[10px] md:text-[0.85vmin] font-bold text-emerald-300">
                    ● Live
                  </span>
                </div>
                <button
                  onClick={() => setIsChatOpen(false)}
                  aria-label="Close chat"
                  className="flex h-9 w-9 md:h-[3vmin] md:w-[3vmin] items-center justify-center rounded-full bg-white/10 text-xs md:text-[1.2vmin] text-gray-300 transition hover:bg-white/20 hover:text-white cursor-pointer"
                  title="Close chat"
                >
                  ✕
                </button>
              </div>

              {/* Messages Body */}
              <div className="flex flex-1 flex-col gap-2 md:gap-[1vmin] overflow-y-auto p-3 md:p-[1.4vmin] [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden bg-[#0d091a]">
                {chatMessages.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-1.5 md:gap-[0.8vmin] text-center text-gray-400">
                    <span className="text-2xl md:text-[3vmin] opacity-60">👋</span>
                    <p className="text-xs sm:text-sm md:text-[1.2vmin] font-medium">No messages yet.</p>
                    <p className="text-[11px] md:text-[1vmin] text-gray-500">Say hello to other players!</p>
                  </div>
                ) : (
                  chatMessages.map((msg) => {
                    const isSelf = currentPlayer && msg.senderId === currentPlayer.id;
                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col gap-0.5 md:gap-[0.2vmin] ${isSelf ? "items-end" : "items-start"}`}
                      >
                        <div className="flex items-center gap-1.5 md:gap-[0.6vmin] px-1 md:px-[0.2vmin]">
                          <span className="text-[10px] md:text-[0.95vmin] font-black" style={{ color: msg.senderColor }}>
                            {msg.senderName} {isSelf ? "(You)" : ""}
                          </span>
                          <span className="text-[9px] md:text-[0.8vmin] text-gray-400">{msg.timestamp}</span>
                        </div>
                        <div
                          className={`max-w-[85%] rounded-xl md:rounded-[1.2vmin] px-3 py-1.5 md:px-[1.2vmin] md:py-[0.8vmin] text-xs md:text-[1.25vmin] font-medium leading-normal shadow ${isSelf
                              ? "bg-gradient-to-r from-purple-600 to-indigo-600 text-white rounded-tr-none"
                              : "bg-[#1c1538] border border-purple-500/30 text-gray-100 rounded-tl-none"
                            }`}
                        >
                          {msg.text}
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={chatMessagesEndRef} />
              </div>

              {/* Input Footer */}
              <form onSubmit={handleSendChatMessage} className="flex items-center gap-2 md:gap-[0.8vmin] border-t border-indigo-500/30 bg-[#160f2e] p-2.5 md:p-[1.1vmin]">
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder="Type a message..."
                  maxLength={200}
                  className="flex-1 min-h-[44px] rounded-lg md:rounded-[0.9vmin] border border-purple-500/40 bg-[#0e091f] px-3 py-2 md:px-[1.2vmin] md:py-[0.8vmin] text-sm md:text-[1.25vmin] font-medium text-white placeholder:text-gray-500 focus:border-cyan-400 focus:bg-[#140c2c] focus:outline-none transition-all"
                />
                <button
                  type="submit"
                  disabled={!chatInput.trim()}
                  className="flex items-center justify-center min-h-[44px] min-w-[44px] rounded-lg md:rounded-[0.9vmin] bg-gradient-to-r from-purple-600 via-indigo-600 to-cyan-600 px-3.5 py-2 md:px-[1.6vmin] md:py-[0.8vmin] text-sm md:text-[1.3vmin] font-black uppercase text-white shadow transition hover:brightness-110 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                  title="Send message"
                >
                  ✈️
                </button>
              </form>
            </div>
          )}
        </>
      )}

        {/* ================= DUAL-COLUMN AUCTION POP-UP MODAL ================= */}
        {activeAuction && (() => {
          // Accent for the whole modal: the game's violet/indigo theme until a
          // bid lands, then the current highest bidder's colour (see
          // auctionAccent). Keeping it here means the border, glow, header and
          // bid controls all breathe in the SAME colour as the auctioned card.
          const accent = auctionAccent(players.find((p) => p.id === activeAuction.highestBidderId));
          return (
          <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-2 sm:p-4 md:p-[2vmin] backdrop-blur-md overflow-y-auto">
            <div
              className="relative flex max-h-[92dvh] w-full max-w-[850px] md:w-[90vmin] flex-col overflow-hidden rounded-2xl md:rounded-[2vmin] border-2 bg-[#120b24] text-white my-auto"
              style={{
                borderColor: accent + "80",
                boxShadow: `0 0 5vmin ${accent}55, inset 0 0 3vmin ${accent}14`,
              }}
            >
              {/* Header */}
              <div
                className="relative flex items-center justify-between border-b bg-[#190f33] px-3 py-2.5 md:px-[2.4vmin] md:py-[1.6vmin]"
                style={{ borderColor: accent + "4d" }}
              >
                <div className="flex items-center gap-2 md:gap-[1vmin]">
                  <span className="text-xl md:text-[2.4vmin]">🔨</span>
                  <div>
                    <h3
                      className="text-sm sm:text-base md:text-[2.2vmin] font-black uppercase tracking-wider"
                      style={{ color: accent, textShadow: `0 0 1.6vmin ${accent}99` }}
                    >
                      PROPERTY AUCTION
                    </h3>
                    <p className="text-[10px] sm:text-xs md:text-[1.1vmin] font-medium text-indigo-200/80">
                      Bidding starts at $2. Highest bidder wins the property!
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 md:gap-[1.2vmin]">
                  <div className="flex items-center gap-1 md:gap-[0.6vmin]">
                    {(() => {
                      const t = activeAuction.timeLeft;
                      const urgent = t <= 3;
                      const warn = t <= 6 && !urgent;
                      const timerColor = urgent ? "#f87171" : warn ? "#fbbf24" : accent;
                      const pct = Math.max(0, Math.min(100, (t / 15) * 100));
                      return (
                        <div
                          className={`flex flex-col items-center gap-0.5 md:gap-[0.5vmin] rounded-xl md:rounded-[1.2vmin] border-2 bg-black/40 px-2.5 py-1 md:px-[1.8vmin] md:py-[0.7vmin] shadow-lg transition-all ${urgent ? "animate-pulse scale-105" : ""}`}
                          style={{
                            borderColor: timerColor + "cc",
                            boxShadow: `0 0 ${urgent ? "3vmin" : "1.6vmin"} ${timerColor}${urgent ? "88" : "44"}`,
                          }}
                        >
                          <div className="flex items-center gap-1.5 md:gap-[0.7vmin] leading-none">
                            <span className="text-xs md:text-[1.5vmin]">⏳</span>
                            <span
                              className={`font-mono ${urgent ? "text-xl md:text-[3.4vmin]" : "text-base md:text-[2.8vmin]"} font-black tabular-nums leading-none text-white transition-all`}
                              style={{ textShadow: `0 0 2vmin ${timerColor}cc` }}
                            >
                              {t}s
                            </span>
                          </div>
                          <span className="text-[9px] md:text-[0.95vmin] font-black uppercase tracking-[0.25vmin] leading-none text-white">
                            {urgent ? "⏱ LAST CHANCE!" : "Time Left"}
                          </span>
                          <div className="h-1 md:h-[0.5vmin] w-16 md:w-[12vmin] overflow-hidden rounded-full bg-white/15">
                            <div
                              className="h-full rounded-full transition-all duration-1000 ease-linear"
                              style={{
                                width: `${pct}%`,
                                background: `linear-gradient(90deg, ${timerColor}66, ${timerColor})`,
                                boxShadow: `0 0 1vmin ${timerColor}`,
                              }}
                            />
                          </div>
                        </div>
                      );
                  })()}
                </div>
              </div>
            </div>

              {/* Body: Dual Column */}
              {(() => {
                const tile = BOARD_TILES.find((t) => t.id === activeAuction.tileId);
                if (!tile) return null;
                const highestBidder = players.find((p) => p.id === activeAuction.highestBidderId);
                const hasMyPassed = myPlayer && activeAuction.passedPlayerIds.includes(myPlayer.id);
                const isMyHighest = myPlayer && activeAuction.highestBidderId === myPlayer.id;

                return (
                  <div className="flex flex-col md:flex-row flex-1 overflow-y-auto p-3 sm:p-4 md:p-[2.4vmin] gap-3 md:gap-[2vmin]">
                    {/* Left Column: Bidding Controls */}
                    <div className="flex flex-1 flex-col gap-2.5 md:gap-[1.8vmin] justify-between">
                      {/* Current Bid Display */}
                      <div className="flex flex-col items-center justify-center rounded-xl md:rounded-[1.6vmin] border-2 bg-[#1b1236] p-3 md:p-[2vmin] text-center shadow-inner"
                        style={{ borderColor: accent + "59" }}
                      >
                        <span className="text-[11px] md:text-[1.2vmin] font-black uppercase tracking-widest text-gray-400">Current Highest Bid</span>
                        <span
                          className="my-1 md:my-[0.4vmin] font-mono text-2xl sm:text-3xl md:text-[4.2vmin] font-black"
                          style={{ color: accent, textShadow: `0 0 2vmin ${accent}cc` }}
                        >
                          ${activeAuction.currentBid.toLocaleString()}
                        </span>
                        {highestBidder ? (
                          <div className="flex items-center gap-1.5 md:gap-[0.7vmin] rounded-full border border-emerald-400/50 bg-emerald-500/15 px-3 py-1 md:px-[1.4vmin] md:py-[0.3vmin]">
                            <span className="h-2.5 w-2.5 md:h-[1.2vmin] md:w-[1.2vmin] rounded-full" style={{ backgroundColor: highestBidder.color }} />
                            <span className="text-xs md:text-[1.35vmin] font-black text-emerald-300">
                              Highest Bidder: {highestBidder.name}
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs md:text-[1.2vmin] font-bold italic text-gray-400">
                            No bids placed yet (Starts at $2)
                          </span>
                        )}
                      </div>

                      {/* Bidding Increments Buttons (+$2, +$10, +$100) */}
                      <div className="flex flex-col gap-1 md:gap-[1vmin]">
                        <span className="text-xs md:text-[1.2vmin] font-black uppercase tracking-wider text-indigo-300">
                          Place a Bid (Shows Resulting Total Bid):
                        </span>
                        <div className="grid grid-cols-3 gap-1.5 md:gap-[1vmin]">
                          {(!highestBidder ? [0, 10, 100] : [2, 10, 100]).map((inc) => (
                            <BidButton
                              key={inc}
                              increment={inc}
                              currentBid={activeAuction.currentBid}
                              money={myPlayer?.money ?? 0}
                              hasCurrentPassed={Boolean(hasMyPassed)}
                              isCurrentHighest={Boolean(isMyHighest)}
                              onBid={handleBidClick}
                            />
                          ))}
                        </div>
                      </div>

                      {/* Status Note & Pass Button */}
                      <div className="flex flex-col gap-1 md:gap-[1vmin]">
                        {isMyHighest ? (
                          <div className="flex items-center justify-center min-h-[44px] rounded-xl md:rounded-[1vmin] border border-emerald-500/40 bg-emerald-950/30 py-2.5 px-3 md:py-[1vmin] text-center text-xs sm:text-sm md:text-[1.25vmin] font-bold text-emerald-300">
                            👑 You are currently the highest bidder!
                          </div>
                        ) : (
                          <button
                            onClick={handlePassAuction}
                            disabled={Boolean(hasMyPassed)}
                            className="w-full flex items-center justify-center min-h-[44px] rounded-xl md:rounded-[1vmin] border border-red-500/40 bg-red-950/40 py-2.5 px-3 md:py-[1.2vmin] text-xs sm:text-sm md:text-[1.3vmin] font-black uppercase text-red-200 transition hover:bg-red-900/60 hover:text-white cursor-pointer active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            Pass / Withdraw from Auction
                          </button>
                        )}
                      </div>

                      {/* Bidders Status Grid */}
                      <div className="flex flex-col gap-1 md:gap-[0.6vmin] border-t border-white/10 pt-2 md:pt-[1.2vmin]">
                        <span className="text-[11px] md:text-[1.15vmin] font-black uppercase text-gray-400">Players Status:</span>
                        <div className="flex flex-wrap gap-1.5 md:gap-[0.6vmin]">
                          {alivePlayers.map((p) => {
                            const isPassed = activeAuction.passedPlayerIds.includes(p.id);
                            const isHighest = activeAuction.highestBidderId === p.id;
                            return (
                              <div
                                key={p.id}
                                className={`flex items-center gap-1 md:gap-[0.5vmin] rounded-full border px-2 py-0.5 md:px-[1vmin] md:py-[0.3vmin] text-[10px] md:text-[1.05vmin] font-bold ${
                                  isHighest
                                    ? "border-emerald-400 bg-emerald-500/20 text-emerald-300"
                                    : isPassed
                                    ? "border-red-500/40 bg-red-950/40 text-gray-500 line-through"
                                    : "border-white/15 bg-white/5 text-gray-200"
                                }`}
                              >
                                <span className="h-2 w-2 md:h-[0.8vmin] md:w-[0.8vmin] rounded-full" style={{ backgroundColor: p.color }} />
                                <span>{p.name}</span>
                                <span>{isHighest ? "👑" : isPassed ? "❌" : "⚡"}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    {/* Right Column: Full Info of the Card Being Auctioned */}
                    <div className="w-full md:w-[42vmin] shrink-0 rounded-xl md:rounded-[1.6vmin] border border-purple-500/30 bg-[#161226] p-3 md:p-[2vmin] shadow-lg flex flex-col justify-between transition-colors duration-300" style={auctionCardStyle(highestBidder)}>
                      <div>
                        {/* Header Badge */}
                        <div className="flex flex-col items-center text-center pb-2.5 md:pb-[1.4vmin] border-b border-white/10">
                          {renderTileIconOrFlag(tile, "w-10 h-7 md:w-[4.8vmin] md:h-[3.2vmin]")}
                          <h4 className="mt-1.5 md:mt-[0.8vmin] text-base md:text-[2.2vmin] font-black text-white uppercase">{tile.name}</h4>
                          <span className="text-xs md:text-[1.2vmin] font-bold text-emerald-400 font-mono">Bank Value: {tile.price}</span>
                        </div>

                        {/* Rent Table */}
                        {PROPERTY_TYPES.has(tile.type) && tile.rents && (
                          <div className="my-2.5 md:my-[1.4vmin] space-y-1 md:space-y-[0.6vmin] text-xs md:text-[1.25vmin]">
                            <div className="text-[11px] md:text-[1.1vmin] font-black uppercase text-purple-300 tracking-wider mb-1 md:mb-[0.4vmin]">Rent Structure:</div>
                            {[
                              { label: "Base Rent", val: tile.rents[0] },
                              { label: "1 House", val: tile.rents[1] },
                              { label: "2 Houses", val: tile.rents[2] },
                              { label: "3 Houses", val: tile.rents[3] },
                              { label: "4 Houses", val: tile.rents[4] },
                              { label: "Hotel", val: tile.rents[5] },
                            ].map((r) => (
                              <div key={r.label} className="flex justify-between text-gray-300">
                                <span>{r.label}</span>
                                <span className="font-mono font-black text-emerald-300">${r.val}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Utility Table */}
                        {UTILITY_TYPES.has(tile.type) && UTILITY_RENT_TABLE[tile.type] && (
                          <div className="my-2.5 md:my-[1.4vmin] space-y-1 md:space-y-[0.6vmin] text-xs md:text-[1.25vmin]">
                            <div className="text-[11px] md:text-[1.1vmin] font-black uppercase text-purple-300 tracking-wider mb-1 md:mb-[0.4vmin]">Utility Rent Tiers:</div>
                            {UTILITY_RENT_TABLE[tile.type].map((amt, idx) => (
                              <div key={idx} className="flex justify-between text-gray-300">
                                <span>If owner holds {idx + 1}</span>
                                <span className="font-mono font-black text-emerald-300">${amt}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* House / Hotel Cost Footer */}
                      {PROPERTY_TYPES.has(tile.type) && (
                        <div className="flex items-center justify-between border-t border-white/10 pt-2 md:pt-[1.2vmin] text-xs md:text-[1.2vmin]">
                          <span className="text-gray-400">🏠 House: <strong className="text-white">${tile.houseCost || 100}</strong></span>
                          <span className="text-gray-400">🏨 Hotel: <strong className="text-white">${tile.hotelCost || 100}</strong></span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
          );
        })()}
        </>
      )}
    </main>
  );
}