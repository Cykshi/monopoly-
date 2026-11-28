// ================= MULTIPLAYER GAMEPLAY FLOW REGRESSION SUITE =================
//
// Verifies:
//   1. Random starting player selection ONCE on the server when host starts:
//      - Stored in authoritative state (`startingPlayerId === currentTurnPlayerId`)
//      - Broadcast identically to ALL connected clients
//      - Truly randomized across starts (not always Player 1)
//      - Preserved across refresh/reconnect
//   2. Full multiplayer turn rotation for 2, 3, 4, 5, and 6 players starting from
//      the server's randomly chosen starting player:
//      - Only the active player can roll
//      - Exact circular rotation with equal turn counts
//      - Reconnect does not change startingPlayerId or currentTurnPlayerId
//   3. Strict Doubles + Card sequence:
//      - Active player rolls doubles -> moves -> lands on card tile
//      - Server sets pending card_draw; extra roll & turn:ended REJECTED (CARD_PENDING)
//      - Other players cannot roll or draw cards while card is pending
//      - Only active player receives card:details; peers receive card:drawn (no private leak)
//      - Second card:draw for same landing REJECTED (CARD_ALREADY_DRAWN)
//      - After non-jail card resolves, same player CAN take doubles extra roll
//      - After Go-to-Jail card resolves on doubles, turn ends IMMEDIATELY (no extra roll)
//
// Run: node backend/run-tests.js test-gameplay-flow

const { io } = require('socket.io-client');

const URL = process.env.SERVER_URL || 'http://127.0.0.1:3099';
let total = 0;
let failed = 0;

function check(name, pass, detail = '') {
  total++;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
}

const connect = () =>
  new Promise((resolve, reject) => {
    const s = io(URL, { reconnectionAttempts: 1, timeout: 4000 });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });

const emitAck = (socket, event, payload, ms = 3000) =>
  new Promise((resolve) => {
    socket.emit(event, payload, resolve);
    setTimeout(() => resolve(null), ms);
  });

const waitFor = (socket, event, ms = 2500) =>
  new Promise((resolve) => {
    const t = setTimeout(() => { socket.off(event, on); resolve(null); }, ms);
    const on = (d) => { clearTimeout(t); socket.off(event, on); resolve(d); };
    socket.once(event, on);
  });

const syncState = (socket) =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 1500);
    socket.once('game:sync', (s) => { clearTimeout(t); resolve(s); });
    socket.emit('game:request-sync', {});
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let actionCounter = 0;
const newActionId = () => `gflow-${Date.now()}-${++actionCounter}`;

const PALETTE = ['#F44336', '#4CAF50', '#2196F3', '#FF9800', '#9C27B0', '#00BCD4'];
const sockets = [];
const track = (s) => { sockets.push(s); return s; };

async function cleanupSockets(list) {
  for (const s of list) {
    try { if (s && s.connected) s.emit('room:leave'); } catch { /* ignore */ }
  }
  await sleep(80);
  for (const s of list) {
    try { if (s && typeof s.disconnect === 'function') s.disconnect(); } catch { /* ignore */ }
  }
}

async function createStartedRoom(playerCount, startPayload = {}) {
  const hostSocket = track(await connect());
  const created = await emitAck(hostSocket, 'room:create', { name: 'P1' });
  const roomId = created.roomId;
  const tokens = [created.token];
  const clientSockets = [hostSocket];

  await emitAck(hostSocket, 'player:identify', { roomId, token: created.token, playerId: 1, name: 'P1' });
  await emitAck(hostSocket, 'player:set-color', { color: PALETTE[0] });

  for (let i = 2; i <= playerCount; i++) {
    const guestSocket = track(await connect());
    const joined = await emitAck(guestSocket, 'room:join', { roomId, name: `P${i}` });
    tokens.push(joined.token);
    clientSockets.push(guestSocket);
    await emitAck(guestSocket, 'player:identify', { roomId, token: joined.token, playerId: i, name: `P${i}` });
    await emitAck(guestSocket, 'player:set-color', { color: PALETTE[i - 1] });
  }

  const startPromises = clientSockets.map((s) => waitFor(s, 'game:started'));
  const startAck = await emitAck(hostSocket, 'game:start', startPayload);
  const startEvents = await Promise.all(startPromises);

  return { roomId, tokens, clientSockets, startAck, startEvents };
}

(async () => {
  console.log('\n=== MULTIPLAYER GAMEPLAY FLOW REGRESSION SUITE ===\n');

  // =========================================================================
  // 1. RANDOM STARTING PLAYER SELECTION ON SERVER (STATISTICAL CHECK)
  // =========================================================================
  console.log('--- 1. SERVER-SIDE RANDOM STARTING PLAYER SELECTION ---');
  {
    const observedStarters = new Set();
    let allClientsMatched = true;
    const trials = 16;

    for (let t = 0; t < trials; t++) {
      const g = await createStartedRoom(3);
      const starter = g.startAck?.state?.startingPlayerId;
      observedStarters.add(starter);
      for (const evt of g.startEvents) {
        if (!evt || evt.startingPlayerId !== starter || evt.currentTurnPlayerId !== starter) {
          allClientsMatched = false;
        }
      }
      await cleanupSockets(g.clientSockets);
    }

    check(`random start across ${trials} 3P rooms produced multiple distinct starters (not hardcoded P1)`,
      observedStarters.size >= 2, `observed=${JSON.stringify([...observedStarters])}`);
    check('every client in every trial received the exact same startingPlayerId & currentTurnPlayerId',
      allClientsMatched);
  }

  // =========================================================================
  // 2. MULTIPLAYER VERIFICATION FOR 2, 3, 4, 5, AND 6 PLAYERS
  // =========================================================================
  console.log('\n--- 2. MULTIPLAYER ROTATION & RECONNECT FOR 2, 3, 4, 5, 6 PLAYERS ---');
  for (const playerCount of [2, 3, 4, 5, 6]) {
    const g = await createStartedRoom(playerCount);
    const starter = g.startAck?.state?.startingPlayerId;
    const validRange = Number.isInteger(starter) && starter >= 1 && starter <= playerCount;
    check(`${playerCount}P: server selected valid startingPlayerId`, validRange, `starter=${starter}`);

    const identicalBroadcast = g.startEvents.every(
      (evt) => evt && evt.startingPlayerId === starter && evt.currentTurnPlayerId === starter
    );
    check(`${playerCount}P: all ${playerCount} clients received identical startingPlayerId & currentTurnPlayerId`,
      identicalBroadcast);

    // Non-active player cannot roll
    const inactiveId = starter === 1 ? 2 : 1;
    const badRoll = await emitAck(g.clientSockets[inactiveId - 1], 'player:rolled', { playerId: inactiveId });
    check(`${playerCount}P: non-active player ${inactiveId} cannot roll (NOT_YOUR_TURN)`,
      badRoll?.ok === false && badRoll?.code === 'NOT_YOUR_TURN');

    // Refresh/reconnect before first roll preserves startingPlayerId and currentTurnPlayerId
    const rejoinSock = track(await connect());
    const rejoinAck = await emitAck(rejoinSock, 'player:rejoin', {
      roomId: g.roomId,
      token: g.tokens[starter - 1],
    });
    check(`${playerCount}P: reconnect preserves startingPlayerId and currentTurnPlayerId`,
      rejoinAck?.ok === true &&
      rejoinAck?.playerState?.startingPlayerId === starter &&
      rejoinAck?.playerState?.currentTurnPlayerId === starter);
    g.clientSockets[starter - 1] = rejoinSock;

    // Play 2 full circular rotations starting from `starter`
    const turnCounts = {};
    for (let id = 1; id <= playerCount; id++) turnCounts[id] = 0;

    let allTurnsOrdered = true;
    for (let round = 0; round < 2; round++) {
      for (let step = 0; step < playerCount; step++) {
        const expectedId = ((starter - 1 + step) % playerCount) + 1;
        const sync = await syncState(g.clientSockets[0]);
        if (!sync || sync.currentTurnPlayerId !== expectedId) {
          allTurnsOrdered = false;
        }
        const roll = await emitAck(g.clientSockets[expectedId - 1], 'player:rolled', {
          playerId: expectedId,
          _testForcedDice: [1, 2],
        });
        if (!roll || !roll.ok) allTurnsOrdered = false;
        const move = await emitAck(g.clientSockets[expectedId - 1], 'player:moved', {
          playerId: expectedId,
          actionId: newActionId(),
        });
        if (!move || !move.ok) allTurnsOrdered = false;
        // If this non-double move landed on a card tile (3, 14, 28), resolve the card first
        if (move && move.pendingCardDraw) {
          const draw = await emitAck(g.clientSockets[expectedId - 1], 'card:draw', {
            playerId: expectedId,
            actionId: newActionId(),
            _testForcedRoll: move.position === 3 ? 1 : 5, // Safe non-jail, non-jump payout
          });
          if (!draw || !draw.ok) allTurnsOrdered = false;
        }
        const end = await emitAck(g.clientSockets[expectedId - 1], 'turn:ended', { playerId: expectedId });
        if (!end || !end.ok) allTurnsOrdered = false;
        turnCounts[expectedId] += 1;
      }
    }

    const equalCounts = Object.values(turnCounts).every((c) => c === 2);
    check(`${playerCount}P: 2 full rotations followed exact circular order from starter ${starter}`,
      allTurnsOrdered && equalCounts, JSON.stringify(turnCounts));

    await cleanupSockets(g.clientSockets);
  }

  // =========================================================================
  // 3. STRICT DOUBLES + CARD SEQUENCE & DUPLICATE PREVENTION
  // =========================================================================
  console.log('\n--- 3. DOUBLES + CARD SEQUENCE (NON-JAIL & GO-TO-JAIL) ---');
  {
    const g = await createStartedRoom(3, { _testStartingPlayerId: 1 });
    const [s1, s2, s3] = g.clientSockets;

    // Move P1 to tile 10 first (non-double 5+5? No, let's do 4+6=10, then P2 & P3 end, or roll doubles to land on 14!)
    // Actually: from tile 0, roll [4, 6] = 10 -> tile 10 (Just Visiting).
    await emitAck(s1, 'player:rolled', { playerId: 1, _testForcedDice: [4, 6] });
    await emitAck(s1, 'player:moved', { playerId: 1, actionId: newActionId() });
    await emitAck(s1, 'turn:ended', { playerId: 1 });

    // P2 & P3 take quick non-card turns
    await emitAck(s2, 'player:rolled', { playerId: 2, _testForcedDice: [1, 3] });
    await emitAck(s2, 'player:moved', { playerId: 2, actionId: newActionId() });
    await emitAck(s2, 'turn:ended', { playerId: 2 });

    await emitAck(s3, 'player:rolled', { playerId: 3, _testForcedDice: [1, 3] });
    await emitAck(s3, 'player:moved', { playerId: 3, actionId: newActionId() });
    await emitAck(s3, 'turn:ended', { playerId: 3 });

    // Now P1 is on tile 10. Roll DOUBLES [2, 2] = 4 -> lands on tile 14 (SURPRISE)!
    const dblRoll1 = await emitAck(s1, 'player:rolled', { playerId: 1, _testForcedDice: [2, 2] });
    check('P1 rolls doubles [2, 2] from tile 10', dblRoll1?.ok === true && dblRoll1?.isDoubles === true && dblRoll1?.hasExtraTurn === true);

    const moveTo14 = await emitAck(s1, 'player:moved', { playerId: 1, actionId: newActionId() });
    check('P1 lands on tile 14 (SURPRISE) with pendingCardDraw=true',
      moveTo14?.ok === true && moveTo14?.position === 14 && moveTo14?.pendingCardDraw === true);

    // Attempt extra roll BEFORE resolving card -> MUST be rejected with CARD_PENDING
    const prematureRoll = await emitAck(s1, 'player:rolled', { playerId: 1, _testForcedDice: [1, 2] });
    check('extra roll BEFORE card resolution is REJECTED (CARD_PENDING)',
      prematureRoll?.ok === false && prematureRoll?.code === 'CARD_PENDING', JSON.stringify(prematureRoll));

    // Attempt turn:ended BEFORE resolving card -> MUST be rejected with CARD_PENDING
    const prematureEnd = await emitAck(s1, 'turn:ended', { playerId: 1 });
    check('turn:ended BEFORE card resolution is REJECTED (CARD_PENDING)',
      prematureEnd?.ok === false && prematureEnd?.code === 'CARD_PENDING', JSON.stringify(prematureEnd));

    // Other player cannot roll while P1 card is pending
    const peerRollDuringCard = await emitAck(s2, 'player:rolled', { playerId: 2 });
    check('other player cannot roll while P1 card is pending (NOT_YOUR_TURN)',
      peerRollDuringCard?.ok === false && peerRollDuringCard?.code === 'NOT_YOUR_TURN');

    // Track private vs public card events
    let p1DetailsCount = 0;
    let p2DetailsCount = 0;
    let p2DrawnCount = 0;
    s1.on('card:details', () => { p1DetailsCount++; });
    s2.on('card:details', () => { p2DetailsCount++; });
    s2.on('card:drawn', () => { p2DrawnCount++; });

    // P1 draws Surprise card 5 (+$250 dividend, stays on tile 14)
    const draw1 = await emitAck(s1, 'card:draw', { playerId: 1, actionId: newActionId(), _testForcedRoll: 5 });
    await sleep(80);
    check('P1 card:draw resolves Surprise 5 (+$250) and preserves hasExtraTurn=true',
      draw1?.ok === true && draw1?.hasExtraTurn === true && draw1?.inJail === false);
    check('only P1 received card:details; peer P2 received card:drawn only (no private leak)',
      p1DetailsCount === 1 && p2DetailsCount === 0 && p2DrawnCount === 1,
      `p1Details=${p1DetailsCount} p2Details=${p2DetailsCount} p2Drawn=${p2DrawnCount}`);

    // Duplicate card:draw for the SAME landing with a BRAND NEW actionId -> MUST be rejected (CARD_ALREADY_DRAWN)
    const dupCardDraw = await emitAck(s1, 'card:draw', { playerId: 1, actionId: newActionId(), _testForcedRoll: 5 });
    check('second card:draw on same landing (new actionId) is REJECTED (CARD_ALREADY_DRAWN)',
      dupCardDraw?.ok === false && dupCardDraw?.code === 'CARD_ALREADY_DRAWN', JSON.stringify(dupCardDraw));

    // NOW after card resolved, P1 CAN take their doubles extra roll!
    // Roll DOUBLES [1, 1] = 2 -> tile 16 (non-card) -> then roll non-double?
    // Even better: roll [6, 6] + [1, 1]? Wait: from tile 14, tile 28 (SURPRISE) is 14 spaces away.
    // Let's test doubles -> Go-to-Jail card right after!
    // First take P1's earned extra roll [1, 2] = 3 -> tile 17, then end turn!
    const extraRollAfterCard = await emitAck(s1, 'player:rolled', { playerId: 1, _testForcedDice: [1, 2] });
    check('P1 takes doubles extra roll AFTER card resolves',
      extraRollAfterCard?.ok === true && extraRollAfterCard?.total === 3);
    await emitAck(s1, 'player:moved', { playerId: 1, actionId: newActionId() });
    await emitAck(s1, 'turn:ended', { playerId: 1 });

    // Now test Doubles + Go-to-Jail card on P2!
    // P2 is at tile 4 -> roll [5, 5] = 10 -> lands on tile 14 (SURPRISE) with doubles!
    const p2DblRoll = await emitAck(s2, 'player:rolled', { playerId: 2, _testForcedDice: [5, 5] });
    check('P2 rolls doubles [5, 5] from tile 4', p2DblRoll?.ok === true && p2DblRoll?.hasExtraTurn === true);
    const p2Move14 = await emitAck(s2, 'player:moved', { playerId: 2, actionId: newActionId() });
    check('P2 lands on tile 14 (SURPRISE) with pendingCardDraw=true',
      p2Move14?.ok === true && p2Move14?.position === 14 && p2Move14?.pendingCardDraw === true);

    // P2 draws Go-to-Jail card (Surprise roll 1)
    const p2JailCard = await emitAck(s2, 'card:draw', { playerId: 2, actionId: newActionId(), _testForcedRoll: 1 });
    check('P2 Go-to-Jail card sends P2 to tile 10, sets inJail=true, clears hasExtraTurn, and immediately advances turn to P3',
      p2JailCard?.ok === true &&
      p2JailCard?.inJail === true &&
      p2JailCard?.position === 10 &&
      p2JailCard?.hasExtraTurn === false &&
      p2JailCard?.currentTurnPlayerId === 3,
      JSON.stringify(p2JailCard));

    // P2 MUST NOT get an extra roll after being sent to jail
    const p2RogueRoll = await emitAck(s2, 'player:rolled', { playerId: 2 });
    check('P2 cannot roll after Go-to-Jail card (NOT_YOUR_TURN)',
      p2RogueRoll?.ok === false && p2RogueRoll?.code === 'NOT_YOUR_TURN');

    // P3 is immediately active and can roll
    const p3Roll = await emitAck(s3, 'player:rolled', { playerId: 3, _testForcedDice: [2, 3] });
    check('P3 is immediately active and rolls cleanly after P2 card jail', p3Roll?.ok === true && p3Roll?.playerId === 3);

    // Verify server-authoritative hasRolledThisTurn across roll -> move -> endTurn -> next turn
    const syncAfterP3Roll = await syncState(s3);
    check('server sync reports hasRolledThisTurn=true and hasExtraTurn=false after P3 non-doubles roll',
      syncAfterP3Roll?.currentTurnPlayerId === 3 &&
      syncAfterP3Roll?.hasRolledThisTurn === true &&
      syncAfterP3Roll?.hasExtraTurn === false);

    await emitAck(s3, 'player:moved', { playerId: 3, actionId: newActionId() });
    // P3 cannot roll again on non-doubles (no repeated roll)
    const p3SecondRoll = await emitAck(s3, 'player:rolled', { playerId: 3, _testForcedDice: [1, 3] });
    check('P3 cannot get repeated roll after non-doubles (NO_EXTRA_ROLL)',
      p3SecondRoll?.ok === false && p3SecondRoll?.code === 'NO_EXTRA_ROLL');

    // P3 ends turn -> P1 starts fresh turn with hasRolledThisTurn=false & hasExtraTurn=false
    const p1TurnPromise = waitFor(s1, 'turn:changed');
    await emitAck(s3, 'turn:ended', { playerId: 3 });
    const p1TurnEvt = await p1TurnPromise;
    check('turn:changed to P1 resets hasRolledThisTurn=false and hasExtraTurn=false',
      p1TurnEvt?.currentTurnPlayerId === 1 &&
      p1TurnEvt?.hasRolledThisTurn === false &&
      p1TurnEvt?.hasExtraTurn === false);

    const syncP1Fresh = await syncState(s1);
    check('P1 fresh turn sync confirms hasRolledThisTurn=false (Roll eligible, not stuck on End Turn)',
      syncP1Fresh?.currentTurnPlayerId === 1 &&
      syncP1Fresh?.hasRolledThisTurn === false &&
      syncP1Fresh?.hasExtraTurn === false);

    // Reconnect mid-turn AFTER P1 rolls non-doubles preserves hasRolledThisTurn=true
    await emitAck(s1, 'player:rolled', { playerId: 1, _testForcedDice: [1, 3] });
    await emitAck(s1, 'player:moved', { playerId: 1, actionId: newActionId() });
    const s1Rejoin = track(await connect());
    const rejoinP1 = await emitAck(s1Rejoin, 'player:rejoin', { roomId: g.roomId, token: g.tokens[0] });
    check('reconnect after non-doubles roll preserves hasRolledThisTurn=true and hasExtraTurn=false',
      rejoinP1?.ok === true &&
      rejoinP1?.playerState?.hasRolledThisTurn === true &&
      rejoinP1?.playerState?.hasExtraTurn === false);

    await cleanupSockets(g.clientSockets);
  }

  console.log(`\n================================================================`);
  console.log(`${total - failed}/${total} checks passed`);
  console.log(`================================================================\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error('TEST ERROR:', err && err.message, err && err.stack);
  await cleanupSockets(sockets);
  process.exit(2);
});
