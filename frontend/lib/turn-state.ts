// ================= TURN SYNCHRONIZATION HELPERS =================
// Pure functions for authoritative multiplayer turn permissions and UI state.
// Decoupled from React and Socket.io so turn gating can be unit-tested headlessly.

export function computeIsMyTurn(
  roomId: string | null,
  myPlayerId: number | null,
  currentTurnPlayerId: number | null | undefined
): boolean {
  if (!roomId || myPlayerId === null || currentTurnPlayerId === null || currentTurnPlayerId === undefined) {
    return false;
  }
  return myPlayerId === currentTurnPlayerId;
}

export interface TurnControlsParams {
  isMyTurn: boolean;
  gamePhase: "YOUR TURN" | "ROLLING..." | "MOVING..." | "ACTION" | "END TURN";
  isRolling: boolean;
  isMoving: boolean;
  currentPlayerName?: string | null;
  currentPlayerId?: number | null;
  hasWinner?: boolean;
  hasExtraTurn?: boolean;
  consecutiveDoubles?: number;
  hasPendingDecision?: boolean;
  hasRolledThisTurn?: boolean;
}

export interface TurnControlsResult {
  canRoll: boolean;
  canEndTurn: boolean;
  showRollButton: boolean;
  showEndTurnButton: boolean;
  showWaitingState: boolean;
  badgeText: string;
  waitingText: string;
}

export function computeTurnControls(params: TurnControlsParams): TurnControlsResult {
  const {
    isMyTurn,
    gamePhase,
    isRolling,
    isMoving,
    currentPlayerName,
    currentPlayerId,
    hasWinner = false,
    hasExtraTurn = false,
    consecutiveDoubles = 0,
    hasPendingDecision = false,
    hasRolledThisTurn,
  } = params;

  if (!isMyTurn) {
    const targetName = currentPlayerName?.trim() || (currentPlayerId ? `Player ${currentPlayerId}` : "Player");
    const badgeName = currentPlayerName?.trim() ? currentPlayerName.trim().toUpperCase() : (currentPlayerId ? `PLAYER ${currentPlayerId}` : "PLAYER");

    const waitingText = isRolling
      ? "🎲 Rolling..."
      : isMoving
        ? "🚶 Moving..."
        : `⏳ Waiting for ${targetName}...`;

    const badgeText = isRolling
      ? "ROLLING..."
      : isMoving
        ? "MOVING..."
        : `WAITING FOR ${badgeName}`;

    return {
      canRoll: false,
      canEndTurn: false,
      showRollButton: false,
      showEndTurnButton: false,
      showWaitingState: true,
      badgeText,
      waitingText,
    };
  }

  // Active player's turn
  if (isRolling || isMoving || gamePhase === "ROLLING..." || gamePhase === "MOVING...") {
    return {
      canRoll: false,
      canEndTurn: false,
      showRollButton: true,
      showEndTurnButton: false,
      showWaitingState: false,
      badgeText: isRolling ? "ROLLING..." : isMoving ? "MOVING..." : gamePhase,
      waitingText: "",
    };
  }

  if (hasPendingDecision) {
    return {
      canRoll: false,
      canEndTurn: false,
      showRollButton: false,
      showEndTurnButton: false,
      showWaitingState: false,
      badgeText: gamePhase,
      waitingText: "⏳ Resolving...",
    };
  }

  // Authoritative server roll state takes precedence over local gamePhase whenever provided:
  // - hasRolledThisTurn === false -> fresh turn, MUST show Roll (never End Turn)
  // - hasRolledThisTurn === true && hasExtraTurn -> earned doubles extra roll
  // - hasRolledThisTurn === true && !hasExtraTurn -> turn actions done, MUST show End Turn
  if (hasRolledThisTurn === false) {
    return {
      canRoll: !hasWinner,
      canEndTurn: false,
      showRollButton: true,
      showEndTurnButton: false,
      showWaitingState: false,
      badgeText: consecutiveDoubles > 0 ? `DOUBLES x${consecutiveDoubles}! ROLL AGAIN` : "YOUR TURN",
      waitingText: "",
    };
  }

  if (hasRolledThisTurn === true) {
    if (hasExtraTurn) {
      return {
        canRoll: !hasWinner,
        canEndTurn: false,
        showRollButton: true,
        showEndTurnButton: false,
        showWaitingState: false,
        badgeText: consecutiveDoubles > 0 ? `DOUBLES x${consecutiveDoubles}! ROLL AGAIN` : "DOUBLES! ROLL AGAIN",
        waitingText: "",
      };
    }
    return {
      canRoll: false,
      canEndTurn: !hasWinner,
      showRollButton: false,
      showEndTurnButton: true,
      showWaitingState: false,
      badgeText: "END TURN",
      waitingText: "",
    };
  }

  if (gamePhase === "YOUR TURN") {
    const canRoll = !hasWinner;
    const badgeText = consecutiveDoubles > 0
      ? `DOUBLES x${consecutiveDoubles}! ROLL AGAIN`
      : gamePhase;
    return {
      canRoll,
      canEndTurn: false,
      showRollButton: true,
      showEndTurnButton: false,
      showWaitingState: false,
      badgeText,
      waitingText: "",
    };
  }

  // ACTION or END TURN phase (fallback when hasRolledThisTurn is omitted)
  const canRollAgain = !hasWinner && hasExtraTurn;
  const canEndTurn = !hasWinner && (gamePhase === "ACTION" || gamePhase === "END TURN") && !hasExtraTurn;
  const badgeText = hasExtraTurn
    ? (consecutiveDoubles > 0 ? `DOUBLES x${consecutiveDoubles}! ROLL AGAIN` : "DOUBLES! ROLL AGAIN")
    : gamePhase;

  return {
    canRoll: canRollAgain,
    canEndTurn,
    showRollButton: hasExtraTurn,
    showEndTurnButton: !hasExtraTurn,
    showWaitingState: false,
    badgeText,
    waitingText: "",
  };
}
