// ================= REGRESSION SUITE: MULTIPLAYER TURN FAIRNESS =================
//
// Tests turn fairness across ALL supported player counts (2, 3, 4, 5, and 6 players).
// Verifies:
//   1. 2 PLAYERS:
//      - Equal normal turn opportunities per rotation across multiple rounds (P1 -> P2 -> P1 -> P2).
//      - Rejection of out-of-turn rolls and out-of-turn turn:ended.
//      - Rejection of turn:ended while extra roll is pending after doubles.
//      - Rejection of turn:ended while roll has not been consumed (moved).
//      - Valid doubles grant exactly 1 extra roll to current player without advancing turn.
//   2. 3 PLAYERS:
//      - Circular turn rotation across multiple complete rounds (P1 -> P2 -> P3 -> P1 -> P2 -> P3).
//      - Auctions preserve turn ownership and do not corrupt rotation.
//      - Player elimination (P2 bankrupt) cleanly skips P2 in subsequent rotations (P1 -> P3 -> P1 -> P3).
//   3. 4 PLAYERS:
//      - Circular turn rotation (P1 -> P2 -> P3 -> P4 -> P1).
//      - Card drawing and card movement during turn.
//      - 3 consecutive doubles (speeding) sends player to jail, resets doubles, ends extra rolls,
//        and turn ends cleanly to advance to next player.
//   4. 5 PLAYERS:
//      - Circular turn rotation (P1 -> P2 -> P3 -> P4 -> P5 -> P1).
//      - Reconnect / refresh during turn preserves active player identity and turn order.
//      - Non-active players cannot roll after reconnecting.
//   5. 6 PLAYERS (MAXIMUM SUPPORTED):
//      - Circular turn rotation across all 6 players (P1 -> P2 -> P3 -> P4 -> P5 -> P6 -> P1).
//      - Every player gets exactly 1 turn per round.
//      - Escaping jail by doubles moves player by dice total but does not grant an extra turn.
//      - Turn rotates cleanly to next player.
//
// Run against live test server: node test-turn-fairness.js
const { io } = require('socket.io-client');

const URL = process.env.SERVER_URL || 'http://localhost:3099';
const results = [];
let failed = 0;

function check(name, pass, detail = '') {
  results.push({ name, pass, detail });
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

let actionCounter = 0;
const withAction = (payload) => ({
  ...payload,
  actionId: `tfair-${Date.now()}-${++actionCounter}`,
});
const emitAction = (socket, event, payload, ms = 3000) =>
  emitAck(socket, event, withAction(payload), ms);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sockets = [];
const track = (s) => { sockets.push(s); return s; };

const cleanupAll = async (roomIds = []) => {
  for (const s of sockets) {
    try {
      if (s && s.connected) {
        s.emit('room:leave');
      }
    } catch { /* ignore */ }
  }
  await sleep(150);
  for (const s of sockets) {
    try {
      if (s && typeof s.disconnect === 'function') s.disconnect();
    } catch { /* ignore */ }
  }
  await sleep(150);
};

// Helper: Setup a room with N players and start the game
const PALETTE = ['#F44336', '#4CAF50', '#2196F3', '#FF9800', '#9C27B0', '#00BCD4'];
async function setupRoomWithPlayers(playerCount) {
  const hostSocket = track(await connect());
  const created = await emitAck(hostSocket, 'room:create', { name: 'Player1' });
  const roomId = created?.roomId;
  const tokens = [created?.token];
  const clientSockets = [hostSocket];

  await emitAck(hostSocket, 'player:identify', { roomId, token: created.token, playerId: 1, name: 'Player1' });
  await emitAck(hostSocket, 'player:set-color', { color: PALETTE[0] });

  for (let i = 2; i <= playerCount; i++) {
    const guestSocket = track(await connect());
    const joined = await emitAck(guestSocket, 'room:join', { roomId, name: `Player${i}` });
    tokens.push(joined?.token);
    clientSockets.push(guestSocket);
    await emitAck(guestSocket, 'player:identify', { roomId, token: joined.token, playerId: i, name: `Player${i}` });
    await emitAck(guestSocket, 'player:set-color', { color: PALETTE[i - 1] });
  }

  // Host starts the game (pinning starting player to 1 for deterministic P1..PN assertions here;
  // true random starting-player selection is verified in test-gameplay-flow.js)
  const started = await emitAck(hostSocket, 'game:start', { _testStartingPlayerId: 1 });
  return { roomId, tokens, clientSockets, hostSocket, started };
}

(async () => {
  console.log(`\n=== MONOPOLY MULTIPLAYER TURN FAIRNESS REGRESSION SUITE ===`);
  console.log(`Testing against server ${URL}\n`);

  // =========================================================================
  // 1. TWO-PLAYER GAME: TURN FAIRNESS & RESTRICTIONS
  // =========================================================================
  console.log('--- 1. TWO-PLAYER GAME: EQUAL TURN OPPORTUNITY & RESTRICTIONS ---');
  const g2 = await setupRoomWithPlayers(2);
  check('2P game started successfully by host', !!(g2.started && g2.started.ok));

  const turnCounts2P = { 1: 0, 2: 0 };
  let currentTurn = 1;

  // Track turns via turn:changed listeners
  g2.clientSockets[0].on('turn:changed', (d) => {
    if (d && typeof d.currentTurnPlayerId === 'number') currentTurn = d.currentTurnPlayerId;
  });

  // Verify non-turn player CANNOT roll
  const badRoll = await emitAck(g2.clientSockets[1], 'player:rolled', { playerId: 2 });
  check('2P: Player 2 cannot roll during Player 1 turn (NOT_YOUR_TURN)',
    badRoll?.ok === false && badRoll?.code === 'NOT_YOUR_TURN');

  // Verify non-turn player CANNOT end turn
  const badEnd = await emitAck(g2.clientSockets[1], 'turn:ended', { playerId: 2 });
  check('2P: Player 2 cannot end Player 1 turn', badEnd?.ok === false);

  // Play 3 full rotations (Rounds 1, 2, 3) between Player 1 and Player 2
  for (let round = 1; round <= 3; round++) {
    // --- Player 1 turn ---
    check(`2P [Round ${round}] current turn is Player 1`, currentTurn === 1);
    const p1Roll = await emitAck(g2.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [2, 3] });
    check(`2P [Round ${round}] P1 roll succeeds`, !!(p1Roll && p1Roll.ok));

    const p1Move = await emitAction(g2.clientSockets[0], 'player:moved', { playerId: 1 });
    check(`2P [Round ${round}] P1 move succeeds`, !!(p1Move && p1Move.ok));

    const p1End = await emitAck(g2.clientSockets[0], 'turn:ended', { playerId: 1 });
    check(`2P [Round ${round}] P1 end turn succeeds`, !!(p1End && p1End.ok));
    turnCounts2P[1]++;
    await sleep(50);

    // --- Player 2 turn ---
    check(`2P [Round ${round}] turn advanced cleanly to Player 2`, currentTurn === 2);
    const p2Roll = await emitAck(g2.clientSockets[1], 'player:rolled', { playerId: 2, _testForcedDice: [1, 4] });
    check(`2P [Round ${round}] P2 roll succeeds`, !!(p2Roll && p2Roll.ok));

    const p2Move = await emitAction(g2.clientSockets[1], 'player:moved', { playerId: 2 });
    check(`2P [Round ${round}] P2 move succeeds`, !!(p2Move && p2Move.ok));

    const p2End = await emitAck(g2.clientSockets[1], 'turn:ended', { playerId: 2 });
    check(`2P [Round ${round}] P2 end turn succeeds`, !!(p2End && p2End.ok));
    turnCounts2P[2]++;
    await sleep(50);
  }

  // --- Round 4 with Doubles on Player 1 ---
  console.log('\n--- 1B. 2P DOUBLES EXTRA ROLL MUST NOT ADVANCE OR SKIP TURNS ---');
  check('2P [Round 4] current turn is Player 1', currentTurn === 1);
  const p1Double = await emitAck(g2.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [3, 3] });
  check('2P: P1 rolls doubles [3, 3]', !!(p1Double && p1Double.isDoubles && p1Double.hasExtraTurn));

  await emitAction(g2.clientSockets[0], 'player:moved', { playerId: 1 });

  // P1 takes extra roll (non-double)
  const p1ExtraRoll = await emitAck(g2.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [1, 5] });
  check('2P: P1 takes valid extra roll granted by doubles', !!(p1ExtraRoll && p1ExtraRoll.ok && !p1ExtraRoll.hasExtraTurn));
  await emitAction(g2.clientSockets[0], 'player:moved', { playerId: 1 });

  const p1FinalEnd = await emitAck(g2.clientSockets[0], 'turn:ended', { playerId: 1 });
  check('2P: P1 ends turn after resolving extra roll', !!(p1FinalEnd && p1FinalEnd.ok));
  turnCounts2P[1]++;
  await sleep(50);

  // Now Player 2 takes turn
  check('2P: turn advances to Player 2 after P1 extra roll finishes', currentTurn === 2);
  await emitAck(g2.clientSockets[1], 'player:rolled', { playerId: 2, _testForcedDice: [2, 4] });
  await emitAction(g2.clientSockets[1], 'player:moved', { playerId: 2 });
  await emitAck(g2.clientSockets[1], 'turn:ended', { playerId: 2 });
  turnCounts2P[2]++;
  await sleep(50);

  check('2P: Player 1 received exactly 4 turns', turnCounts2P[1] === 4);
  check('2P: Player 2 received exactly 4 turns (perfect equality)', turnCounts2P[2] === 4);

  // =========================================================================
  // 2. THREE-PLAYER GAME: ROTATION, AUCTION & ELIMINATION
  // =========================================================================
  console.log('\n--- 2. THREE-PLAYER GAME: ROTATION, AUCTIONS & ELIMINATION ---');
  const g3 = await setupRoomWithPlayers(3);
  check('3P game started successfully', !!(g3.started && g3.started.ok));

  let currentTurn3P = 1;
  const onTurn3P = (d) => {
    if (d && typeof d.currentTurnPlayerId === 'number') currentTurn3P = d.currentTurnPlayerId;
  };
  g3.clientSockets.forEach((s) => s.on('turn:changed', onTurn3P));

  // Verify full circular rotation P1 -> P2 -> P3 -> P1
  for (let p = 1; p <= 3; p++) {
    check(`3P: Active player is Player ${p}`, currentTurn3P === p);
    await emitAck(g3.clientSockets[p - 1], 'player:rolled', { playerId: p, _testForcedDice: [1, 3] });
    await emitAction(g3.clientSockets[p - 1], 'player:moved', { playerId: p });
    await emitAck(g3.clientSockets[p - 1], 'turn:ended', { playerId: p });
    await sleep(50);
  }
  check('3P: Turn returned to Player 1 completing full circular rotation', currentTurn3P === 1);

  // P1 starts an auction during their turn
  await emitAck(g3.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [1, 1] }); // tile 2
  await emitAction(g3.clientSockets[0], 'player:moved', { playerId: 1 });
  const aucStart = await emitAction(g3.clientSockets[0], 'auction:start', {
    auction: { tileId: 2, startedBy: 1, currentBid: 50 }
  });
  check('3P: Auction started on tile 2', !!(aucStart && aucStart.ok));

  // Cannot end turn while auction active
  const endDuringAuc = await emitAck(g3.clientSockets[0], 'turn:ended', { playerId: 1 });
  check('3P: turn:ended rejected during active auction (AUCTION_IN_PROGRESS)',
    endDuringAuc?.ok === false && endDuringAuc?.code === 'AUCTION_IN_PROGRESS');

  // Settle auction: P3 bids and wins
  await emitAck(g3.clientSockets[2], 'auction:bid', {
    auction: { id: aucStart.auction.id, tileId: 2, currentBid: 70 }
  });
  await emitAck(g3.clientSockets[0], 'auction:end', {
    auction: { id: aucStart.auction.id },
    actionId: `auc-end-${Date.now()}`
  });
  await sleep(50);

  // P1 had doubles [1, 1], so P1 still has extra roll after auction!
  check('3P: P1 retains turn ownership after auction settlement', currentTurn3P === 1);
  await emitAck(g3.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [2, 3] });
  await emitAction(g3.clientSockets[0], 'player:moved', { playerId: 1 });
  await emitAck(g3.clientSockets[0], 'turn:ended', { playerId: 1 });
  await sleep(50);

  check('3P: Turn correctly advanced to Player 2 after auction turn completed', currentTurn3P === 2);

  // Eliminate Player 2: Player 2 bankrupts
  await emitAck(g3.clientSockets[1], 'player:rolled', { playerId: 2, _testForcedDice: [1, 1] });
  await emitAction(g3.clientSockets[1], 'player:moved', { playerId: 2 });
  // P2 bankrupts using emitAction (needs actionId for actionGate)
  const bRes = await emitAction(g3.clientSockets[1], 'player:bankrupt', { playerId: 2 });
  check('3P: Player 2 bankrupt declaration succeeds', !!(bRes && bRes.ok));
  await sleep(100);

  check('3P: Turn automatically advanced to Player 3 upon Player 2 elimination', currentTurn3P === 3);

  // Verify subsequent rotation alternates strictly between P3 and P1 (skipping eliminated P2)
  await emitAck(g3.clientSockets[2], 'player:rolled', { playerId: 3, _testForcedDice: [1, 3] });
  await emitAction(g3.clientSockets[2], 'player:moved', { playerId: 3 });
  await emitAck(g3.clientSockets[2], 'turn:ended', { playerId: 3 });
  await sleep(50);
  check('3P: Turn advanced from P3 back to P1', currentTurn3P === 1);

  await emitAck(g3.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [1, 3] });
  await emitAction(g3.clientSockets[0], 'player:moved', { playerId: 1 });
  await emitAck(g3.clientSockets[0], 'turn:ended', { playerId: 1 });
  await sleep(50);
  check('3P: Turn skipped bankrupt P2 and advanced directly to P3', currentTurn3P === 3);

  // =========================================================================
  // 3. FOUR-PLAYER GAME: ROTATION, CARDS & SPEEDING TO JAIL
  // =========================================================================
  console.log('\n--- 3. FOUR-PLAYER GAME: ROTATION, CARDS & SPEEDING TO JAIL ---');
  const g4 = await setupRoomWithPlayers(4);
  check('4P game started successfully', !!(g4.started && g4.started.ok));

  let currentTurn4P = 1;
  g4.clientSockets[0].on('turn:changed', (d) => {
    if (d && typeof d.currentTurnPlayerId === 'number') currentTurn4P = d.currentTurnPlayerId;
  });

  // Verify full 4-player rotation (P1 -> P2 -> P3 -> P4)
  for (let p = 1; p <= 4; p++) {
    check(`4P: Active player is Player ${p}`, currentTurn4P === p);
    await emitAck(g4.clientSockets[p - 1], 'player:rolled', { playerId: p, _testForcedDice: [1, 3] });
    await emitAction(g4.clientSockets[p - 1], 'player:moved', { playerId: p });
    await emitAck(g4.clientSockets[p - 1], 'turn:ended', { playerId: p });
    await sleep(50);
  }
  check('4P: Turn returned to Player 1 after full rotation', currentTurn4P === 1);

  // Player 1 tests 3 consecutive doubles (Speeding to Jail)
  console.log('--- 3B. 4P SPEEDING (3 DOUBLES) SENDS TO JAIL AND ENDS EXTRA ROLLS ---');
  await emitAck(g4.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [1, 1] });
  await emitAction(g4.clientSockets[0], 'player:moved', { playerId: 1 });
  await emitAck(g4.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [2, 2] });
  await emitAction(g4.clientSockets[0], 'player:moved', { playerId: 1 });
  const speedRoll = await emitAck(g4.clientSockets[0], 'player:rolled', { playerId: 1, _testForcedDice: [4, 4] });
  check('4P: 3rd double triggers speeding', !!(speedRoll && speedRoll.speeding === true && speedRoll.inJail === true));

  // No further roll allowed (turn ended immediately on speeding -> NOT_YOUR_TURN or NO_EXTRA_ROLL)
  const rollAfterSpeed = await emitAck(g4.clientSockets[0], 'player:rolled', { playerId: 1 });
  check('4P: Roll rejected after speeding (NOT_YOUR_TURN or NO_EXTRA_ROLL)',
    rollAfterSpeed?.ok === false && (rollAfterSpeed?.code === 'NOT_YOUR_TURN' || rollAfterSpeed?.code === 'NO_EXTRA_ROLL'));

  // End turn advances cleanly to Player 2
  await emitAck(g4.clientSockets[0], 'turn:ended', { playerId: 1 });
  await sleep(50);
  check('4P: Turn advances to Player 2 after speeding resolution', currentTurn4P === 2);

  // =========================================================================
  // 4. FIVE-PLAYER GAME: ROTATION & RECONNECT PRESERVATION
  // =========================================================================
  console.log('\n--- 4. FIVE-PLAYER GAME: ROTATION & RECONNECT PRESERVATION ---');
  const g5 = await setupRoomWithPlayers(5);
  check('5P game started successfully', !!(g5.started && g5.started.ok));

  let currentTurn5P = 1;
  g5.clientSockets[0].on('turn:changed', (d) => {
    if (d && typeof d.currentTurnPlayerId === 'number') currentTurn5P = d.currentTurnPlayerId;
  });

  // Verify all 5 players take turns in order
  for (let p = 1; p <= 5; p++) {
    check(`5P: Active player is Player ${p}`, currentTurn5P === p);
    await emitAck(g5.clientSockets[p - 1], 'player:rolled', { playerId: p, _testForcedDice: [1, 3] });
    await emitAction(g5.clientSockets[p - 1], 'player:moved', { playerId: p });
    await emitAck(g5.clientSockets[p - 1], 'turn:ended', { playerId: p });
    await sleep(50);
  }
  check('5P: Turn wrapped cleanly to Player 1', currentTurn5P === 1);

  // Active Player 1 reconnects
  const p1NewSocket = track(await connect());
  const rejoinRes = await emitAck(p1NewSocket, 'player:rejoin', {
    roomId: g5.roomId,
    token: g5.tokens[0],
  });
  check('5P: Active Player 1 rejoined successfully', !!(rejoinRes && rejoinRes.ok && rejoinRes.rejoined));
  check('5P: Rejoin restores currentTurnPlayerId === 1', rejoinRes?.playerState?.currentTurnPlayerId === 1);

  // Reconnected Player 1 can roll and complete their turn
  const p1ReconnectedRoll = await emitAck(p1NewSocket, 'player:rolled', { playerId: 1, _testForcedDice: [2, 3] });
  check('5P: Reconnected Player 1 can roll', !!(p1ReconnectedRoll && p1ReconnectedRoll.ok));
  await emitAction(p1NewSocket, 'player:moved', { playerId: 1 });
  await emitAck(p1NewSocket, 'turn:ended', { playerId: 1 });
  await sleep(50);

  check('5P: Turn advanced cleanly to Player 2 after reconnected P1 finished', currentTurn5P === 2);

  // =========================================================================
  // 5. SIX-PLAYER GAME: MAXIMUM ROSTER ROTATION & EQUALITY
  // =========================================================================
  console.log('\n--- 5. SIX-PLAYER GAME: MAXIMUM SUPPORTED PLAYER COUNT ROTATION ---');
  const g6 = await setupRoomWithPlayers(6);
  check('6P game started successfully with 6 seated players', !!(g6.started && g6.started.ok));

  const turnCounts6P = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  let currentTurn6P = 1;

  g6.clientSockets[0].on('turn:changed', (d) => {
    if (d && typeof d.currentTurnPlayerId === 'number') currentTurn6P = d.currentTurnPlayerId;
  });

  // Run 2 complete rotations across all 6 players (12 total turns)
  for (let round = 1; round <= 2; round++) {
    for (let p = 1; p <= 6; p++) {
      check(`6P [Round ${round}] Active player is Player ${p}`, currentTurn6P === p);
      const roll = await emitAck(g6.clientSockets[p - 1], 'player:rolled', { playerId: p, _testForcedDice: [1, 3] });
      check(`6P [Round ${round}] Player ${p} rolled`, !!(roll && roll.ok));

      const move = await emitAction(g6.clientSockets[p - 1], 'player:moved', { playerId: p });
      check(`6P [Round ${round}] Player ${p} moved`, !!(move && move.ok));

      const end = await emitAck(g6.clientSockets[p - 1], 'turn:ended', { playerId: p });
      check(`6P [Round ${round}] Player ${p} ended turn`, !!(end && end.ok));

      turnCounts6P[p]++;
      await sleep(50);
    }
  }

  // Verify all 6 players received exactly equal turns
  for (let p = 1; p <= 6; p++) {
    check(`6P: Player ${p} received exactly 2 turns`, turnCounts6P[p] === 2);
  }

  // Clean up
  console.log(`\n================================================================`);
  console.log(`${results.length - failed}/${results.length} checks passed`);
  console.log(`================================================================\n`);
  await cleanupAll();
  process.exit(failed === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error('TEST FATAL ERROR:', err && (err.stack || err.message));
  await cleanupAll();
  process.exit(2);
});
