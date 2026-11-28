// Test: Card Draw Privacy — End-to-End Server Events + Frontend UI Decision Flow
// Verifies with two live players (Alice & Bob) AND the real transpiled frontend
// UI-state modules (frontend/lib/card-privacy.ts & frontend/lib/restore-state.ts):
//   1. Remote roll replay NEVER triggers local landing/card draws or property
//      modals on another player's client.
//   2. When Player A lands on a card tile (non-movement card):
//      - Player A receives private `card:details` + sees card details popup.
//      - Player B NEVER receives `card:details`, receives ONLY sanitized `card:drawn`
//        with generic notification, NO card details, NO card popup, NO buy/claim buttons.
//   3. When Player A draws a movement card onto an unowned property:
//      - Player A sees the card details AND Buy / Pass & Auction decision buttons.
//      - Player B's `card:drawn` omits `unowned_property` decision prompts; Player B
//        sees NO card details, NO property purchase popup, and NO Buy/Auction buttons
//        (even if Player B inspects the tile on the board).
//   4. Refresh / reconnect & game:request-sync NEVER leak card info or Player A's
//      pending purchase decision to Player B, while preserving Player A's own state.
//   5. When Player A chooses AUCTION, BOTH Player A and Player B receive `auction:start`
//      and see the auction interface.
//   6. Public game-state changes from cards (position, money, jail) sync normally.

const { io } = require('socket.io-client');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL = process.env.SERVER_URL || 'http://localhost:3002';
const results = [];
let failed = 0;

function check(name, pass, detail = '') {
  results.push({ name, pass, detail });
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
}

// Transpile frontend/lib/card-privacy.ts and frontend/lib/restore-state.ts once
// using the frontend's own TypeScript compiler so we test the REAL client logic.
function loadFrontendModules() {
  const frontendDir = path.resolve(__dirname, '..', 'frontend');
  const cardPrivacySrc = path.join(frontendDir, 'lib', 'card-privacy.ts');
  const restoreStateSrc = path.join(frontendDir, 'lib', 'restore-state.ts');
  if (!fs.existsSync(cardPrivacySrc)) throw new Error(`missing ${cardPrivacySrc}`);
  if (!fs.existsSync(restoreStateSrc)) throw new Error(`missing ${restoreStateSrc}`);

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-privacy-test-'));
  const tscBin = path.join(frontendDir, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [
    tscBin,
    cardPrivacySrc,
    restoreStateSrc,
    '--outDir', outDir,
    '--module', 'commonjs',
    '--target', 'es2019',
    '--moduleResolution', 'node',
    '--skipLibCheck',
  ], { stdio: 'inherit' });

  const cardPrivacy = require(path.join(outDir, 'card-privacy.js'));
  const restoreState = require(path.join(outDir, 'restore-state.js'));
  return { cardPrivacy, restoreState };
}

const connect = () =>
  new Promise((resolve, reject) => {
    const s = io(URL, { reconnectionAttempts: 1, timeout: 4000 });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });

const emitAck = (socket, event, payload, ms = 2500) =>
  new Promise((resolve) => {
    socket.emit(event, payload, resolve);
    setTimeout(() => resolve(null), ms);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
const newActionId = () => `card-priv-${Date.now()}-${++seq}`;

const syncState = (socket) =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 1500);
    socket.once('game:sync', (s) => { clearTimeout(t); resolve(s); });
    socket.emit('game:request-sync', {});
  });

const playerIn = (state, id) => ((state && state.players) || []).find((p) => p.id === id);

const sockets = [];
const track = (s) => { sockets.push(s); return s; };

const cleanup = async (roomId) => {
  const alive = sockets.filter((s) => s && s.connected);
  if (roomId && alive.length) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 750);
      alive[0].once('room:left', () => { clearTimeout(t); resolve(); });
      alive[0].emit('room:leave');
    });
  }
  for (const s of sockets) {
    try { if (s && typeof s.disconnect === 'function') s.disconnect(); } catch { /* ignore */ }
  }
  await sleep(150);
};

async function movePlayerToTile(activeSocket, otherSocket, playerId, otherPlayerId, targetTile) {
  let state = await syncState(activeSocket);
  let pos = playerIn(state, playerId).position;
  let dist = (targetTile - pos + 40) % 40;
  if (dist === 0) return;

  while (dist > 0) {
    const step = Math.min(dist, 11);
    const d1 = step === 1 ? 0 : Math.max(1, Math.floor(step / 2));
    const d2 = step - d1;
    const forced = d1 === d2 && step >= 3 ? [d1 - 1, d2 + 1] : [d1, d2];
    await emitAck(activeSocket, 'player:rolled', { playerId, _testForcedDice: forced });
    const mv = await emitAck(activeSocket, 'player:moved', { playerId, actionId: newActionId() });
    if (mv && mv.pendingCardDraw && dist - step > 0) {
      await emitAck(activeSocket, 'card:draw', { playerId, actionId: newActionId(), _testForcedRoll: 5 });
    }
    dist -= step;
    if (dist > 0) {
      await emitAck(activeSocket, 'turn:ended', { playerId });
      await emitAck(otherSocket, 'turn:ended', { playerId: otherPlayerId });
    }
  }
}

(async () => {
  console.log('\n=== CARD DRAW PRIVACY & UI FLOW REGRESSION TEST ===\n');

  const { cardPrivacy, restoreState } = loadFrontendModules();
  const {
    shouldRunLocalLanding,
    resolveCardEventForClient,
    computePropertyModalPermissions,
  } = cardPrivacy;
  const { computeRestoredState } = restoreState;

  // =========================================================================
  // PART 1: Remote roll replay MUST NOT trigger local landing / cards / modals
  // =========================================================================
  console.log('--- Part 1: Remote roll replay isolation ---');
  check(
    'online remote replay (broadcast=false) does NOT run local landing for Player B',
    shouldRunLocalLanding({ isOnline: true, isBroadcast: false, landingPlayerId: 1, myPlayerId: 2 }) === false
  );
  check(
    'online mismatched playerId does NOT run local landing for Player B',
    shouldRunLocalLanding({ isOnline: true, isBroadcast: true, landingPlayerId: 1, myPlayerId: 2 }) === false
  );
  check(
    'online unidentified client (myPlayerId=null) does NOT run local landing',
    shouldRunLocalLanding({ isOnline: true, isBroadcast: true, landingPlayerId: 1, myPlayerId: null }) === false
  );
  check(
    'online acting player own move DOES run local landing for Player A',
    shouldRunLocalLanding({ isOnline: true, isBroadcast: true, landingPlayerId: 1, myPlayerId: 1 }) === true
  );

  // =========================================================================
  // SETUP LIVE TWO-PLAYER ROOM (Alice = Player 1, Bob = Player 2)
  // =========================================================================
  const A = track(await connect());
  const created = await emitAck(A, 'room:create', { name: 'Alice' });
  const roomId = created.roomId;
  const tokenA = created.token;
  check('setup: room created', !!(created && created.ok && roomId));

  const B = track(await connect());
  const bJoin = await emitAck(B, 'room:join', { roomId, name: 'Bob' });
  const tokenB = bJoin.token;
  check('setup: Bob joined room', !!(bJoin && bJoin.ok && tokenB));

  const idA = await emitAck(A, 'player:identify', { roomId, token: tokenA, playerId: 1, name: 'Alice' });
  const idB = await emitAck(B, 'player:identify', { roomId, token: tokenB, playerId: 2, name: 'Bob' });
  check('setup: both players identified', !!(idA && idA.ok && idB && idB.ok));

  // Start the game with a deterministic roll (1+2 = 3 -> Tile 3 TREASURE!)
  const firstRoll = await emitAck(A, 'player:rolled', { playerId: 1, _testForcedDice: [1, 2] });
  check('setup: game started via player:rolled', !!(firstRoll && firstRoll.ok));
  await emitAck(A, 'player:moved', { playerId: 1, actionId: newActionId() });

  let state = await syncState(A);
  let p1Pos = playerIn(state, 1).position;
  if (p1Pos !== 3) {
    await emitAck(A, 'turn:ended', { playerId: 1 });
    await emitAck(B, 'turn:ended', { playerId: 2 });
    await movePlayerToTile(A, B, 1, 2, 3);
    state = await syncState(A);
    p1Pos = playerIn(state, 1).position;
  }
  check('Alice positioned on tile 3 (TREASURE)', p1Pos === 3, `pos=${p1Pos}`);

  // =========================================================================
  // PART 2: Non-movement card draw (Treasure roll 1: +$100)
  // =========================================================================
  console.log('\n--- Part 2: Non-movement card (Alice sees popup; Bob sees only generic notice) ---');

  let alicePrivate1 = null;
  let bobPrivate1 = null;
  let bobPublic1 = null;
  A.once('card:details', (d) => { alicePrivate1 = d; });
  B.once('card:details', (d) => { bobPrivate1 = d; });
  B.once('card:drawn', (d) => { bobPublic1 = d; });

  const draw1Ack = await emitAck(A, 'card:draw', {
    playerId: 1,
    actionId: newActionId(),
    _testForcedRoll: 1,
  });
  await sleep(300);

  check('Alice card:draw ack succeeded', !!(draw1Ack && draw1Ack.ok));
  check('Alice received targeted card:details', !!(alicePrivate1 && alicePrivate1.card && alicePrivate1.card.title === 'Treasure Chest'));
  check('Bob NEVER received card:details', bobPrivate1 === null, `got=${JSON.stringify(bobPrivate1)}`);
  check('Bob received public card:drawn', !!bobPublic1);
  check('Bob public card:drawn omits roll and card object', bobPublic1 && bobPublic1.roll === undefined && bobPublic1.card === undefined);

  // Feed REAL server events into the frontend UI reducer for Alice and Bob
  const aliceUi1 = resolveCardEventForClient(alicePrivate1, {
    source: 'card:details',
    myPlayerId: 1,
    playerName: 'Alice',
  });
  check('UI (Alice): sees private card popup with title & description',
    aliceUi1.isPrivateForMe === true &&
    aliceUi1.shouldShowCardPopup === true &&
    aliceUi1.privateCardBanner &&
    aliceUi1.privateCardBanner.title === 'Treasure Chest' &&
    aliceUi1.privateCardBanner.description.includes('$100'));

  const bobUi1 = resolveCardEventForClient(bobPublic1, {
    source: 'card:drawn',
    myPlayerId: 2,
    playerName: 'Alice',
  });
  check('UI (Bob): does NOT see card popup or private details',
    bobUi1.isPrivateForMe === false &&
    bobUi1.shouldShowCardPopup === false &&
    bobUi1.privateCardBanner === null &&
    bobUi1.shouldOpenPropertyModal === false);
  check('UI (Bob): log shows only generic card draw notification',
    bobUi1.logMessages.length === 1 &&
    bobUi1.logMessages[0] === 'Alice drew a Treasure card.',
    JSON.stringify(bobUi1.logMessages));

  // Defense-in-depth: even if card:details were somehow passed to Bob's reducer, Bob MUST ignore it
  const bobDefended = resolveCardEventForClient(alicePrivate1, {
    source: 'card:details',
    myPlayerId: 2,
    playerName: 'Alice',
  });
  check('UI (Bob): defense-in-depth rejects card:details belonging to Player 1',
    bobDefended.isPrivateForMe === false &&
    bobDefended.shouldShowCardPopup === false &&
    bobDefended.privateCardBanner === null &&
    bobDefended.shouldOpenPropertyModal === false);

  // =========================================================================
  // PART 3: Card movement to unowned property (Treasure roll 5 -> Airport 1, tile 5)
  // =========================================================================
  console.log('\n--- Part 3: Card moves Alice to unowned Airport 1 (Buy/Auction only for Alice) ---');

  // Advance to a fresh turn for Alice so Part 3 is a new turn's card draw (not a duplicate draw on the same landing)
  await emitAck(A, 'turn:ended', { playerId: 1 });
  await emitAck(B, 'turn:ended', { playerId: 2 });

  let alicePrivate2 = null;
  let bobPrivate2 = null;
  let bobPublic2 = null;
  A.once('card:details', (d) => { alicePrivate2 = d; });
  B.once('card:details', (d) => { bobPrivate2 = d; });
  B.once('card:drawn', (d) => { bobPublic2 = d; });

  const draw2Ack = await emitAck(A, 'card:draw', {
    playerId: 1,
    actionId: newActionId(),
    _testForcedRoll: 5, // Advance to nearest Airport -> Tile 5 (unowned, $160)
  });
  await sleep(300);

  check('Alice moved to tile 5 (Airport 1) via Treasure 5',
    !!(draw2Ack && draw2Ack.ok && draw2Ack.position === 5 && draw2Ack.landingEffect && draw2Ack.landingEffect.type === 'unowned_property'));
  check('Alice received card:details with unowned_property landingEffect',
    !!(alicePrivate2 && alicePrivate2.landingEffect && alicePrivate2.landingEffect.type === 'unowned_property' && alicePrivate2.landingEffect.tileId === 5));
  check('Bob NEVER received card:details for movement card', bobPrivate2 === null);
  check('Bob received public card:drawn with updated position=5',
    !!(bobPublic2 && bobPublic2.playerId === 1 && bobPublic2.position === 5));
  check('Bob public card:drawn STRIPPED private unowned_property landingEffect',
    bobPublic2 && bobPublic2.landingEffect === null,
    `landingEffect=${JSON.stringify(bobPublic2 && bobPublic2.landingEffect)}`);

  const aliceUi2 = resolveCardEventForClient(alicePrivate2, {
    source: 'card:details',
    myPlayerId: 1,
    playerName: 'Alice',
    destTileName: 'AIRPORT 1',
  });
  check('UI (Alice): opens property purchase modal for tile 5 with card banner',
    aliceUi2.shouldOpenPropertyModal === true &&
    aliceUi2.propertyModalTileId === 5 &&
    aliceUi2.privateCardBanner &&
    aliceUi2.privateCardBanner.hasUnownedPropertyDecision === true &&
    aliceUi2.privateCardBanner.description.includes('Airport'));

  const aliceModalPerms = computePropertyModalPermissions({
    tileId: 5,
    isOwnable: true,
    tilePrice: 160,
    tileOwnerId: undefined,
    roomId,
    myPlayerId: 1,
    currentTurnPlayerId: 1,
    actingPlayerPosition: 5,
    actingPlayerMoney: draw2Ack.money,
    enableAuction: true,
  });
  check('UI (Alice): sees Buy and Pass & Auction buttons (mandatory decision)',
    aliceModalPerms.canDecideUnowned === true &&
    aliceModalPerms.canBuy === true &&
    aliceModalPerms.canAuction === true &&
    aliceModalPerms.isMandatoryDecision === true);

  const bobUi2 = resolveCardEventForClient(bobPublic2, {
    source: 'card:drawn',
    myPlayerId: 2,
    playerName: 'Alice',
    destTileName: 'AIRPORT 1',
  });
  check('UI (Bob): does NOT open card popup or property purchase modal',
    bobUi2.shouldShowCardPopup === false &&
    bobUi2.privateCardBanner === null &&
    bobUi2.shouldOpenPropertyModal === false &&
    bobUi2.propertyModalTileId === null);

  // Even if Bob clicks tile 5 on the board to inspect it while it is Alice's turn,
  // Bob MUST NOT see Buy or Pass & Auction buttons or be locked in mandatory mode!
  const bobInspectPerms = computePropertyModalPermissions({
    tileId: 5,
    isOwnable: true,
    tilePrice: 160,
    tileOwnerId: undefined,
    roomId,
    myPlayerId: 2,
    currentTurnPlayerId: 1,
    actingPlayerPosition: 0,
    actingPlayerMoney: 1500,
    enableAuction: true,
  });
  check('UI (Bob): sees NO Buy/Auction buttons and NO mandatory lock on tile 5',
    bobInspectPerms.canDecideUnowned === false &&
    bobInspectPerms.canBuy === false &&
    bobInspectPerms.canAuction === false &&
    bobInspectPerms.isMandatoryDecision === false);

  // Bob attempting to buy tile 5 directly over the wire is rejected by server
  const bobBuyAttempt = await emitAck(B, 'property:bought', {
    playerId: 2,
    tileId: 5,
    actionId: newActionId(),
  });
  check('Server rejects Bob trying to buy Alice card-landed property',
    !!(bobBuyAttempt && bobBuyAttempt.ok === false), JSON.stringify(bobBuyAttempt));

  // =========================================================================
  // PART 4: Refresh / Reconnect & game:request-sync MUST NOT leak card/pendingAction
  // =========================================================================
  console.log('\n--- Part 4: Refresh / Reconnect does NOT leak card info to Bob ---');

  // game:request-sync for Bob vs Alice
  const syncB = await syncState(B);
  const syncA = await syncState(A);
  check('game:sync for Bob returns pendingAction=null (no leak)',
    syncB && syncB.pendingAction === null, JSON.stringify(syncB && syncB.pendingAction));
  check('game:sync for Alice returns Alice own pendingAction for tile 5',
    !!(syncA && syncA.pendingAction && syncA.pendingAction.playerId === 1 && syncA.pendingAction.tileId === 5));

  // Bob refreshes/reconnects via player:rejoin
  const BRejoin = track(await connect());
  const rejoinB = await emitAck(BRejoin, 'player:rejoin', { roomId, token: tokenB });
  check('Bob rejoin succeeded', !!(rejoinB && rejoinB.ok && rejoinB.rejoined));
  check('Bob rejoin playerState has pendingAction=null (no leak)',
    rejoinB && rejoinB.playerState && rejoinB.playerState.pendingAction === null,
    JSON.stringify(rejoinB && rejoinB.playerState && rejoinB.playerState.pendingAction));
  check('Bob rejoin playerState contains no private card fields',
    rejoinB && rejoinB.playerState && rejoinB.playerState.card === undefined && rejoinB.playerState.lastCard === undefined);

  const restoredB = computeRestoredState(rejoinB.playerState);
  check('UI (Bob reconnect): computeRestoredState produces pendingAction=null',
    restoredB.pendingAction === null);

  // Defense-in-depth: even if a payload with Alice's pendingAction were handed to Bob's restore mapper
  const restoredBDefended = computeRestoredState({
    ...rejoinB.playerState,
    pendingAction: { type: 'buy_property', playerId: 1, tileId: 5, price: 160 },
  });
  check('UI (Bob reconnect): computeRestoredState strips foreign pendingAction',
    restoredBDefended.pendingAction === null);

  // Alice refreshes/reconnects via player:rejoin
  const ARejoin = track(await connect());
  const rejoinA = await emitAck(ARejoin, 'player:rejoin', { roomId, token: tokenA });
  check('Alice rejoin succeeded', !!(rejoinA && rejoinA.ok && rejoinA.rejoined));
  check('Alice rejoin playerState preserves her own pendingAction for tile 5',
    !!(rejoinA && rejoinA.playerState && rejoinA.playerState.pendingAction && rejoinA.playerState.pendingAction.tileId === 5));
  const restoredA = computeRestoredState(rejoinA.playerState);
  check('UI (Alice reconnect): computeRestoredState preserves her own pendingAction',
    !!(restoredA.pendingAction && restoredA.pendingAction.playerId === 1 && restoredA.pendingAction.tileId === 5));

  // =========================================================================
  // PART 5: Player A chooses AUCTION -> BOTH players see the auction
  // =========================================================================
  console.log('\n--- Part 5: Alice chooses AUCTION -> both players see auction ---');

  let bobAuctionStart = null;
  BRejoin.once('auction:start', (d) => { bobAuctionStart = d; });

  const auctionId = `auc-${Date.now()}`;
  const auctionRes = await emitAck(ARejoin, 'auction:start', {
    playerId: 1,
    auction: {
      id: auctionId,
      tileId: 5,
      currentBid: 2,
    },
  });
  await sleep(300);

  check('Alice started auction on tile 5 (ack ok with authoritative auction)',
    !!(auctionRes && auctionRes.ok && auctionRes.auction && auctionRes.auction.tileId === 5));
  check('Bob received auction:start broadcast for tile 5',
    !!(bobAuctionStart && bobAuctionStart.auction && bobAuctionStart.auction.tileId === 5));

  // After auction starts, pendingAction is cleared and activeAuction is visible to both
  const syncBAuction = await syncState(BRejoin);
  check('Both players see live activeAuction on tile 5 via sync',
    !!(syncBAuction && syncBAuction.activeAuction && syncBAuction.activeAuction.tileId === 5 && syncBAuction.pendingAction === null));

  // End auction cleanly so turns can continue
  await emitAck(ARejoin, 'auction:pass', { auction: { id: auctionId, passedPlayerIds: [1] } });
  await emitAck(BRejoin, 'auction:pass', { auction: { id: auctionId, passedPlayerIds: [1, 2] } });
  await emitAck(ARejoin, 'auction:end', { auction: { id: auctionId } });

  // =========================================================================
  // PART 6: Public state changes from cards still synchronize normally
  // =========================================================================
  console.log('\n--- Part 6: Public card state changes (jail / money) sync normally ---');

  await emitAck(ARejoin, 'turn:ended', { playerId: 1 });
  await emitAck(BRejoin, 'turn:ended', { playerId: 2 });
  await movePlayerToTile(ARejoin, BRejoin, 1, 2, 14); // Tile 14 = SURPRISE

  let bobJailEvent = null;
  let bobJailPrivate = null;
  BRejoin.once('card:drawn', (d) => { bobJailEvent = d; });
  BRejoin.once('card:details', (d) => { bobJailPrivate = d; });

  const jailAck = await emitAck(ARejoin, 'card:draw', {
    playerId: 1,
    actionId: newActionId(),
    _testForcedRoll: 1, // Surprise 1 -> Sent straight to JAIL (tile 10)
  });
  await sleep(300);

  check('Alice Surprise roll 1 sent Alice to JAIL (tile 10)',
    !!(jailAck && jailAck.ok && jailAck.position === 10 && jailAck.inJail === true));
  check('Bob NEVER received card:details for jail card', bobJailPrivate === null);
  check('Bob received public card:drawn with synced position=10 and inJail=true',
    !!(bobJailEvent && bobJailEvent.position === 10 && bobJailEvent.inJail === true && bobJailEvent.card === undefined && bobJailEvent.roll === undefined));

  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  await cleanup(roomId);
  process.exit(failed === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error('TEST ERROR:', err && err.message, err && err.stack);
  await cleanup();
  process.exit(2);
});
