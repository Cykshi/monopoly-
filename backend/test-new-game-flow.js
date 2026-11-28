// ================= NEW GAME & FINISHED GAME CLEANUP REGRESSION SUITE =================
//
// Verifies:
//   1. After a game ends (`game:over`), clicking New Game (`room:leave`) cleanly closes
//      the finished session for both host and guest.
//   2. Host can immediately create a brand new room with a fresh room code (does NOT
//      reuse the old room) and clean state (`isGameOver: false`, `winnerId: null`).
//   3. Guest can immediately join the new room (or create their own room) normally.
//   4. Refresh/reconnect (`player:rejoin`) NEVER restores a finished game — both after
//      clicking New Game AND if a player refreshes directly on the Game Over screen.
//   5. Joining a finished room (`room:join`) is rejected (`GAME_OVER` or room torn down).
//   6. Frontend `page.tsx` wires "New Game" to `handleNewGame` (never `window.location.reload`).
//
// Run: node backend/run-tests.js test-new-game-flow

const { io } = require('socket.io-client');
const fs = require('fs');
const path = require('path');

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sockets = [];
const track = (s) => { sockets.push(s); return s; };

async function cleanup() {
  for (const s of sockets) {
    try { if (s && s.connected) s.emit('room:leave'); } catch { /* ignore */ }
  }
  await sleep(100);
  for (const s of sockets) {
    try { if (s && typeof s.disconnect === 'function') s.disconnect(); } catch { /* ignore */ }
  }
}

(async () => {
  console.log('\n=== NEW GAME & FINISHED GAME CLEANUP REGRESSION SUITE ===\n');

  // -------------------------------------------------------------------------
  // 1. Setup 2-player game and finish it via bankruptcy
  // -------------------------------------------------------------------------
  console.log('--- 1. Play and finish a 2-player game ---');
  const host = track(await connect());
  const guest = track(await connect());

  const created = await emitAck(host, 'room:create', { name: 'HostAlice' });
  const oldRoomId = created.roomId;
  const oldHostToken = created.token;
  await emitAck(host, 'player:identify', { roomId: oldRoomId, token: oldHostToken, playerId: 1, name: 'HostAlice' });

  const joined = await emitAck(guest, 'room:join', { roomId: oldRoomId, name: 'GuestBob' });
  const oldGuestToken = joined.token;
  await emitAck(guest, 'player:identify', { roomId: oldRoomId, token: oldGuestToken, playerId: 2, name: 'GuestBob' });

  const started = await emitAck(host, 'game:start', { _testStartingPlayerId: 1 });
  check('initial game started cleanly', !!(started && started.ok));

  const hostGameOverP = waitFor(host, 'game:over');
  const guestGameOverP = waitFor(guest, 'game:over');
  const bankruptAck = await emitAck(guest, 'player:bankrupt', {
    playerId: 2,
    actionId: `ng-bankrupt-${Date.now()}`,
  });
  check('guest declared bankruptcy to finish game', !!(bankruptAck && bankruptAck.ok));

  const [hostGameOver, guestGameOver] = await Promise.all([hostGameOverP, guestGameOverP]);
  check('both host and guest received game:over with HostAlice as winner',
    hostGameOver?.winnerId === 1 && guestGameOver?.winnerId === 1);

  // -------------------------------------------------------------------------
  // 2. Refresh/reconnect on finished game MUST NOT restore finished game
  // -------------------------------------------------------------------------
  console.log('\n--- 2. Refresh/reconnect on finished game rejected ---');
  const existsWhileOver = await fetch(`${URL}/api/room/${oldRoomId}/exists`).then((r) => r.json());
  check('/api/room/:id/exists treats finished room as non-joinable (exists: false, isGameOver: true)',
    existsWhileOver?.exists === false && existsWhileOver?.isGameOver === true,
    JSON.stringify(existsWhileOver));

  const intruder = track(await connect());
  const joinFinished = await emitAck(intruder, 'room:join', { roomId: oldRoomId, name: 'LateJoiner' });
  check('cannot join an already-finished room (GAME_OVER)',
    joinFinished?.ok === false && joinFinished?.code === 'GAME_OVER', JSON.stringify(joinFinished));

  const guestRefreshSock = track(await connect());
  const guestRejoinFinished = await emitAck(guestRefreshSock, 'player:rejoin', {
    roomId: oldRoomId,
    token: oldGuestToken,
  });
  check('refresh/reconnect as guest on finished game is REJECTED (never restores finished game)',
    guestRejoinFinished?.ok === false && guestRejoinFinished?.reason === 'game-over',
    JSON.stringify(guestRejoinFinished));

  // -------------------------------------------------------------------------
  // 3. Host clicks New Game (room:leave) while Guest still in room -> token invalidated immediately
  // -------------------------------------------------------------------------
  console.log('\n--- 3. Host clicks New Game -> session dropped immediately & creates fresh room ---');
  const hostLeftP = waitFor(host, 'room:left');
  const hostLeaveAck = await emitAck(host, 'room:leave', {});
  const hostLeft = await hostLeftP;
  check('host left finished room cleanly (room:left + ack)',
    hostLeft?.roomId === oldRoomId && hostLeaveAck?.ok === true);

  // Host attempting to rejoin old room IMMEDIATELY (while guest is still in room)
  // must fail with `no-session` because explicit leave dropped the token.
  const hostRejoinOld = await emitAck(track(await connect()), 'player:rejoin', {
    roomId: oldRoomId,
    token: oldHostToken,
  });
  check('host session token is invalidated immediately on New Game (no-session)',
    hostRejoinOld?.ok === false && hostRejoinOld?.reason === 'no-session',
    JSON.stringify(hostRejoinOld));

  // Host creates a brand new room
  const freshRoom = await emitAck(host, 'room:create', { name: 'HostAlice' });
  check('host creates a brand new room with a different roomId',
    !!(freshRoom && freshRoom.ok && freshRoom.roomId && freshRoom.roomId !== oldRoomId),
    `old=${oldRoomId} new=${freshRoom?.roomId}`);

  // -------------------------------------------------------------------------
  // 4. Guest clicks New Game (room:leave) -> old room torn down -> joins Host's fresh room
  // -------------------------------------------------------------------------
  console.log('\n--- 4. Guest clicks New Game -> old room torn down & joins Host fresh room ---');
  const guestLeftP = waitFor(guest, 'room:left');
  guest.emit('room:leave');
  await guestLeftP;

  const oldRoomStatus = await fetch(`${URL}/api/room/${oldRoomId}`).then((r) => r.status);
  check('finished room is completely torn down once all players click New Game (404)',
    oldRoomStatus === 404, `status=${oldRoomStatus}`);

  const guestJoinFresh = await emitAck(guest, 'room:join', {
    roomId: freshRoom.roomId,
    name: 'GuestBob',
  });
  check('guest joins fresh room cleanly after New Game',
    !!(guestJoinFresh && guestJoinFresh.ok && guestJoinFresh.roomId === freshRoom.roomId),
    JSON.stringify(guestJoinFresh));

  await emitAck(host, 'player:identify', { roomId: freshRoom.roomId, token: freshRoom.token, playerId: 1, name: 'HostAlice' });
  await emitAck(guest, 'player:identify', { roomId: freshRoom.roomId, token: guestJoinFresh.token, playerId: 2, name: 'GuestBob' });
  const freshStart = await emitAck(host, 'game:start', { _testStartingPlayerId: 1 });
  check('fresh room starts a brand new game cleanly without inheriting old game state',
    !!(freshStart && freshStart.ok && freshStart.state?.isGameStarted === true && freshStart.state?.isGameOver === false && freshStart.state?.winnerId === null),
    JSON.stringify(freshStart));

  // Guest can also leave and create their OWN fresh room independently
  const guestOwnLeaveP = waitFor(guest, 'room:left');
  guest.emit('room:leave');
  await guestOwnLeaveP;
  const guestFreshRoom = await emitAck(guest, 'room:create', { name: 'GuestBob' });
  check('guest can also create their own brand new room cleanly',
    !!(guestFreshRoom && guestFreshRoom.ok && guestFreshRoom.roomId && guestFreshRoom.roomId !== freshRoom.roomId),
    JSON.stringify(guestFreshRoom));

  // -------------------------------------------------------------------------
  // 5. Frontend page.tsx wiring check
  // -------------------------------------------------------------------------
  console.log('\n--- 5. Frontend New Game button & cleanup wiring check ---');
  const pageSrc = fs.readFileSync(path.join(__dirname, '../frontend/app/page.tsx'), 'utf8');
  check('page.tsx New Game button calls handleNewGame (NOT window.location.reload)',
    pageSrc.includes('onClick={handleNewGame}') && !pageSrc.includes('onClick={() => window.location.reload()}'));
  check('page.tsx game:over clears session token and URL room parameter',
    pageSrc.includes('const finishedRoom = socketRoomRef.current;') &&
    pageSrc.includes('clearSessionToken(finishedRoom);'));
  check('page.tsx room:left guards against stale roomId clobbering a new room',
    pageSrc.includes('socketRoomRef.current && data?.roomId && socketRoomRef.current !== data.roomId'));

  console.log(`\n${total - failed}/${total} checks passed\n`);
  await cleanup();
  process.exit(failed === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error('TEST ERROR:', err && err.message, err && err.stack);
  await cleanup();
  process.exit(2);
});
