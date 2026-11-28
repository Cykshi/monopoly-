// ================= AUTHORITATIVE START GAME HELPERS =================
// Pure helpers governing host-only Start Game controls and authoritative
// `game:started` state synchronization across all clients in a room.

import type { RestoredPlayer, RestoredRoomSettings } from "./restore-state";

export interface StartGameControlsParams {
  roomId: string | null;
  roomRole: "host" | "guest" | null;
  isGameStarted: boolean;
  seatedCount: number;
  isStarting: boolean;
  minPlayers?: number;
}

export interface StartGameControls {
  isHost: boolean;
  isGuest: boolean;
  canStart: boolean;
  isDisabled: boolean;
  buttonLabel: string;
  waitingMessage: string | null;
}

export function computeStartGameControls(
  params: StartGameControlsParams
): StartGameControls {
  const {
    roomId,
    roomRole,
    isGameStarted,
    seatedCount,
    isStarting,
    minPlayers = 2,
  } = params;

  const isMultiplayer = Boolean(roomId);
  const isHost = !isMultiplayer || roomRole === "host";
  const isGuest = isMultiplayer && !isHost;

  if (isGameStarted) {
    return {
      isHost,
      isGuest,
      canStart: false,
      isDisabled: true,
      buttonLabel: "Game Started",
      waitingMessage: null,
    };
  }

  if (isGuest) {
    return {
      isHost: false,
      isGuest: true,
      canStart: false,
      isDisabled: true,
      buttonLabel: "Start Game",
      waitingMessage: "Waiting for host to start...",
    };
  }

  if (isStarting) {
    return {
      isHost: true,
      isGuest: false,
      canStart: false,
      isDisabled: true,
      buttonLabel: "Starting...",
      waitingMessage: null,
    };
  }

  const hasEnoughPlayers = seatedCount >= minPlayers;
  return {
    isHost: true,
    isGuest: false,
    canStart: hasEnoughPlayers,
    isDisabled: !hasEnoughPlayers,
    buttonLabel: hasEnoughPlayers ? "Start Game" : `Need ${minPlayers}+ Players`,
    waitingMessage: hasEnoughPlayers
      ? null
      : `Waiting for at least ${minPlayers} players to join...`,
  };
}

export interface GameStartedPayload {
  roomId?: string;
  isGameStarted?: boolean;
  startedAt?: number | null;
  startedBy?: number | null;
  hostPlayerId?: number | null;
  players?: RestoredPlayer[];
  currentTurnPlayerId?: number | null;
  startingPlayerId?: number | null;
  turnDeadline?: number | null;
  settings?: RestoredRoomSettings;
  maxPlayers?: number;
  consecutiveDoubles?: number;
  hasExtraTurn?: boolean;
}

export interface NormalizedStartState {
  isGameStarted: boolean;
  players: RestoredPlayer[] | null;
  currentTurnPlayerId: number | null;
  startingPlayerId: number | null;
  turnDeadline: number | null;
  settings: RestoredRoomSettings | null;
  maxPlayers: number | null;
  hostPlayerId: number | null;
  startedAt: number | null;
}

export function extractAuthoritativeStartState(
  payload: GameStartedPayload | null | undefined
): NormalizedStartState | null {
  if (!payload || payload.isGameStarted !== true) {
    return null;
  }

  const currentTurnPlayerId =
    typeof payload.currentTurnPlayerId === "number"
      ? payload.currentTurnPlayerId
      : null;

  const startingPlayerId =
    typeof payload.startingPlayerId === "number"
      ? payload.startingPlayerId
      : currentTurnPlayerId;

  const players =
    Array.isArray(payload.players) && payload.players.length > 0
      ? currentTurnPlayerId !== null
        ? payload.players.map((p) => ({
            ...p,
            isCurrentPlayer: p.id === currentTurnPlayerId,
          }))
        : payload.players
      : null;

  return {
    isGameStarted: true,
    players,
    currentTurnPlayerId,
    startingPlayerId,
    turnDeadline:
      typeof payload.turnDeadline === "number" ? payload.turnDeadline : null,
    settings: payload.settings ?? null,
    maxPlayers:
      typeof payload.maxPlayers === "number" ? payload.maxPlayers : null,
    hostPlayerId:
      typeof payload.hostPlayerId === "number" ? payload.hostPlayerId : null,
    startedAt: typeof payload.startedAt === "number" ? payload.startedAt : null,
  };
}
