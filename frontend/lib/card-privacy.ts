// ================= CARD PRIVACY & MODAL OWNERSHIP HELPERS =================
// Pure functions for authoritative card-draw visibility, landing execution, and
// property purchase/auction modal permissions. Decoupled from React and
// Socket.IO so the exact client decision logic can be tested headlessly against
// real server events (card:details, card:drawn, player:rolled, player:rejoin).

import { computeIsMyTurn } from "./turn-state";

export interface CardEventPayload {
  ok: boolean;
  actionId?: string;
  playerId: number;
  kind: "treasure" | "surprise";
  roll?: number;
  card?: {
    id: string;
    title: string;
    description: string;
    money: number;
    grantSkillCard: boolean;
    grantJailCard?: boolean;
    movementType: string;
  };
  fromPosition: number;
  position: number;
  money: number;
  cardMoneyDelta?: number;
  passedGo?: boolean;
  salary?: number;
  grantSkillCard?: boolean;
  grantJailCard?: boolean;
  jailCards?: number;
  swap?: {
    targetId: number;
    targetName?: string;
    targetPosition: number;
    targetOldPosition: number;
  } | null;
  inJail?: boolean;
  jailTurns?: number;
  consecutiveDoubles?: number;
  hasExtraTurn?: boolean;
  landingEffect?: {
    type: string;
    tileId?: number;
    amount?: number;
    paid?: number;
    price?: number | null;
    canBuy?: boolean;
    ownerId?: number;
    fee?: number;
    payout?: number;
    isBankrupt?: boolean;
    isMortgaged?: boolean;
    ownerInJail?: boolean;
  } | null;
  code?: string;
  error?: string;
}

export interface PrivateCardModalState {
  playerId: number;
  kind: "treasure" | "surprise";
  roll: number;
  title: string;
  description: string;
  moneyDelta: number;
  passedGo: boolean;
  salary: number;
  grantSkillCard: boolean;
  grantJailCard: boolean;
  inJail: boolean;
  destinationTileId: number | null;
  destinationTileName: string | null;
  hasUnownedPropertyDecision: boolean;
}

export interface CardEventClientResolution {
  isPrivateForMe: boolean;
  shouldShowCardPopup: boolean;
  privateCardBanner: PrivateCardModalState | null;
  shouldOpenPropertyModal: boolean;
  propertyModalTileId: number | null;
  grantSkillCardToMe: boolean;
  logMessages: string[];
}

export interface LocalLandingParams {
  isOnline: boolean;
  isBroadcast: boolean;
  landingPlayerId: number;
  myPlayerId: number | null;
}

/**
 * Decides whether THIS client should execute local landing consequences
 * (emitting card:draw, tax:pay, rent:paid, or opening the property decision
 * modal).
 *
 * In networked multiplayer (`isOnline === true`), ONLY the acting player's own
 * non-remote move (`isBroadcast && myPlayerId !== null && landingPlayerId === myPlayerId`)
 * may trigger landing actions or open purchase modals. Replaying a peer's dice
 * roll is strictly visual animation — never local card drawing or modal opening.
 */
export function shouldRunLocalLanding(params: LocalLandingParams): boolean {
  const { isOnline, isBroadcast, landingPlayerId, myPlayerId } = params;
  if (!isBroadcast) return false;
  if (!isOnline) return true;
  return myPlayerId !== null && landingPlayerId === myPlayerId;
}

/**
 * Pure reducer mapping an incoming `card:details` (private) or `card:drawn`
 * (public) event into exact UI state changes for this client.
 *
 * Guarantees:
 * - `card:drawn` NEVER displays private card details, NEVER opens a card popup,
 *   and NEVER opens a property buy/auction modal.
 * - `card:details` ONLY displays private card details or opens a property
 *   decision modal when `myPlayerId !== null && event.playerId === myPlayerId`.
 */
export function resolveCardEventForClient(
  event: CardEventPayload,
  params: {
    source: "card:details" | "card:drawn";
    myPlayerId: number | null;
    playerName: string;
    swapTargetName?: string | null;
    destTileName?: string | null;
    ownerName?: string | null;
  }
): CardEventClientResolution {
  const { source, myPlayerId, playerName, swapTargetName, destTileName, ownerName } = params;
  const isPrivateForMe =
    source === "card:details" &&
    myPlayerId !== null &&
    event.playerId === myPlayerId;

  const logMessages: string[] = [];

  if (isPrivateForMe && typeof event.roll === "number") {
    if (event.kind === "treasure") {
      if (event.roll <= 2) {
        logMessages.push(`${playerName} drew Treasure (${event.roll}): +$100 from the bank.`);
      } else if (event.roll <= 4) {
        logMessages.push(`${playerName} drew Treasure (${event.roll}): +$200 and a free Movement Card.`);
      } else if (event.roll === 5) {
        logMessages.push(`${playerName} drew Treasure (${event.roll}): advances to the nearest Airport.`);
      } else {
        logMessages.push(`${playerName} drew Treasure (${event.roll}): pays -$150 luxury tax.`);
      }
    } else {
      if (event.roll <= 2) {
        logMessages.push(`${playerName} drew Surprise (${event.roll}): sent straight to JAIL.`);
      } else if (event.roll <= 4) {
        logMessages.push(`${playerName} drew Surprise (${event.roll}): jumps forward 8 spaces.`);
      } else if (event.roll === 5) {
        logMessages.push(`${playerName} drew Surprise (${event.roll}): receives a $250 dividend.`);
      } else if (event.swap) {
        logMessages.push(
          `${playerName} drew Surprise (${event.roll}): swapped places with ${swapTargetName || `Player ${event.swap.targetId}`}.`
        );
      } else {
        logMessages.push(`${playerName} drew Surprise (${event.roll}): no one else to swap with.`);
      }
    }
  } else {
    // Public notification only — never reveal card roll, title, description, or private reward
    logMessages.push(`${playerName} drew a ${event.kind === "treasure" ? "Treasure" : "Surprise"} card.`);
  }

  if (event.grantJailCard && isPrivateForMe) {
    logMessages.push(`🎉 ${playerName} received a Get Out of Jail Free card!`);
  }

  const movedNotToJail =
    event.position !== event.fromPosition &&
    !event.inJail &&
    event.card?.movementType !== "jail";

  let shouldOpenPropertyModal = false;
  let propertyModalTileId: number | null = null;

  if (movedNotToJail) {
    const destLabel = destTileName || `tile ${event.position}`;
    if (event.landingEffect?.type === "unowned_property") {
      if (isPrivateForMe) {
        logMessages.push(`${playerName} advanced to ${destLabel}.`);
        shouldOpenPropertyModal = true;
        propertyModalTileId = event.position;
      }
    } else if (event.landingEffect?.type === "rent") {
      const rentPaid = event.landingEffect.paid ?? event.landingEffect.amount ?? 0;
      const ownerLabel = ownerName || `Player ${event.landingEffect.ownerId}`;
      if (rentPaid > 0) {
        logMessages.push(`${playerName} advanced to ${destLabel} and paid -$${rentPaid} rent to ${ownerLabel}.`);
      } else if (event.landingEffect.isMortgaged) {
        logMessages.push(`${playerName} advanced to ${destLabel} (owned by ${ownerLabel}) but it is MORTGAGED and collects no rent.`);
      } else {
        logMessages.push(`${playerName} advanced to ${destLabel} — no rent due.`);
      }
    } else if (event.landingEffect?.type === "tax") {
      logMessages.push(
        `${playerName} advanced to ${destLabel} and paid -$${event.landingEffect.paid ?? event.landingEffect.amount} tax.`
      );
    } else if (event.landingEffect?.type === "club") {
      logMessages.push(
        `${playerName} advanced to CLUB and paid -$${event.landingEffect.paid ?? event.landingEffect.fee} fee.`
      );
    } else if (event.landingEffect?.type === "rest_house") {
      if ((event.landingEffect.payout || 0) > 0) {
        logMessages.push(`${playerName} advanced to REST HOUSE and collected +$${event.landingEffect.payout}.`);
      } else {
        logMessages.push(`${playerName} advanced to REST HOUSE.`);
      }
    }
  }

  const privateCardBanner: PrivateCardModalState | null =
    isPrivateForMe && event.card && typeof event.roll === "number"
      ? {
          playerId: event.playerId,
          kind: event.kind,
          roll: event.roll,
          title: event.card.title,
          description: event.card.description,
          moneyDelta: event.card.money ?? 0,
          passedGo: Boolean(event.passedGo),
          salary: event.salary ?? 0,
          grantSkillCard: Boolean(event.grantSkillCard),
          grantJailCard: Boolean(event.grantJailCard),
          inJail: Boolean(event.inJail),
          destinationTileId: movedNotToJail ? event.position : null,
          destinationTileName: movedNotToJail ? (destTileName || `tile ${event.position}`) : null,
          hasUnownedPropertyDecision: shouldOpenPropertyModal,
        }
      : null;

  return {
    isPrivateForMe,
    // Standalone private card popup opens ONLY for the drawing player when
    // there isn't already a property decision modal taking focus (the property
    // modal renders `privateCardBanner` inline at the top so the player sees
    // both the card details and Buy/Auction buttons in one place).
    shouldShowCardPopup: Boolean(privateCardBanner && !shouldOpenPropertyModal),
    privateCardBanner,
    shouldOpenPropertyModal,
    propertyModalTileId,
    grantSkillCardToMe: Boolean(isPrivateForMe && event.grantSkillCard),
    logMessages,
  };
}

export interface PropertyModalPermissionParams {
  tileId: number | null;
  isOwnable: boolean;
  tilePrice: number | null;
  tileOwnerId: number | undefined;
  roomId: string | null;
  myPlayerId: number | null;
  currentTurnPlayerId: number | null | undefined;
  actingPlayerPosition: number | null | undefined;
  actingPlayerMoney: number;
  enableAuction: boolean;
}

export interface PropertyModalPermissions {
  isMyTurn: boolean;
  canDecideUnowned: boolean;
  canBuy: boolean;
  canAuction: boolean;
  isMandatoryDecision: boolean;
  isOwnedByMe: boolean;
  canManageOwnedProperty: boolean;
}

/**
 * Computes whether THIS client may see/click Buy, Pass & Auction, or owner
 * management buttons inside the property modal, and whether the modal is a
 * mandatory (non-dismissible) landing decision.
 *
 * In multiplayer (`roomId !== null`), decisions are strictly gated on:
 *   1. `isMyTurn` (derived from authoritative `myPlayerId === currentTurnPlayerId`)
 *   2. `actingPlayerPosition === tileId` (the player actually landed on this tile)
 */
export function computePropertyModalPermissions(
  params: PropertyModalPermissionParams
): PropertyModalPermissions {
  const {
    tileId,
    isOwnable,
    tilePrice,
    tileOwnerId,
    roomId,
    myPlayerId,
    currentTurnPlayerId,
    actingPlayerPosition,
    actingPlayerMoney,
    enableAuction,
  } = params;

  const isMultiplayer = Boolean(roomId);
  const isMyTurn = isMultiplayer
    ? computeIsMyTurn(roomId, myPlayerId, currentTurnPlayerId)
    : true;

  const isUnownedOwnable =
    tileId !== null && isOwnable && tileOwnerId === undefined;

  const isStandingOnTile =
    tileId !== null &&
    typeof actingPlayerPosition === "number" &&
    actingPlayerPosition === tileId;

  const canDecideUnowned = Boolean(
    isUnownedOwnable && isMyTurn && isStandingOnTile
  );

  const canBuy = Boolean(
    canDecideUnowned &&
      tilePrice !== null &&
      tilePrice > 0 &&
      actingPlayerMoney >= tilePrice
  );

  const canAuction = Boolean(canDecideUnowned && enableAuction);
  const isMandatoryDecision = canAuction;

  const viewerId = isMultiplayer ? myPlayerId : (currentTurnPlayerId ?? null);
  const isOwnedByMe = Boolean(
    tileOwnerId !== undefined && viewerId !== null && tileOwnerId === viewerId
  );
  const canManageOwnedProperty = Boolean(isOwnedByMe && isMyTurn);

  return {
    isMyTurn,
    canDecideUnowned,
    canBuy,
    canAuction,
    isMandatoryDecision,
    isOwnedByMe,
    canManageOwnedProperty,
  };
}
