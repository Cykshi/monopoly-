// Test: Multiplayer Start Game Authorization & Synchronization
// Covers:
//   1. Frontend Start Game button / waiting message rules for host vs guest.
//   2. Solo host cannot start with fewer than 2 seated players (NOT_ENOUGH_PLAYERS).
//   3. Guest attempting `game:start` is rejected by server (NOT_HOST).
//   4. Guest sending forged `game:start` (claiming isHost/role/playerId) is rejected (NOT_HOST).
//   5. Guest forging `game:started` broadcast is dropped by server and reaches no peer.
//   6. Settings remain unchanged/editable only by host until host starts.
//   7. Host refresh/reconnect preserves host authority; guest refresh/reconnect remains guest.
//   8. Host starts game -> ALL players receive authoritative `game:started` simultaneously
//      with identical turn order, settings, and `isGameStarted: true`.
//   9. Game starts only once: duplicate `game:start` rejected with GAME_ALREADY_STARTED,
//      no second `game:started` broadcast emitted.
//  10. Refresh/reconnect AFTER start preserves `isGameStarted: true` and host/guest roles.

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

function loadFrontendModules() {
  const frontendDir = path.resolve(__dirname, '..', 'frontend');
  const startGameSrc = path.join(frontendDir, 'lib', 'start-game.ts');
  const restoreStateSrc = path.join(frontendDir, 'lib', 'restore-state.ts');
  if (!fs.existsSync(startGameSrc)) throw new Error(`missing ${startGameSrc}`);
  if (!fs.existsSync(restoreStateSrc)) throw new Error(`missing ${restoreStateSrc}`);

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-game-test-'));
  const tscBin = path.join(frontendDir, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [
    tscBin,
    startGameSrc,
    restoreStateSrc,
    '--outDir', outDir,
    '--module', 'commonjs',
    '--target', 'es2019',
    '--moduleResolution', 'node',
    '--skipLibCheck',
  ], { stdio: 'inherit' });

  return {
    startGame: require(path.join(outDir, 'start-game.js')),
    restoreState: require(path.join(outDir, 'restore-state.js')),
  };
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

(async () => {
  console.log('\n=== START GAME AUTHORIZATION & SYNCHRONIZATION SUITE ===\n');

  const { startGame, restoreState } = loadFrontendModules();
  const { computeStartGameControls, extractAuthoritativeStartState } = startGame;
  const { computeRestoredState } = restoreState;

  // =========================================================================
  // PART 1: Frontend Start Game UI controls (Host vs Guest)
  // =========================================================================
  console.log('--- Part 1: Frontend Start Game UI controls ---');
  const guestCtrl = computeStartGameControls({
    roomId: 'ABC234',
    roomRole: 'guest',
    isGameStarted: false,
    seatedCount: 2,
    isStarting: false,
  });
  check('UI (Guest): button disabled & waiting message shown',
    guestCtrl.isGuest === true &&
    guestCtrl.isHost === false &&
    guestCtrl.canStart === false &&
    guestCtrl.isDisabled === true &&
    guestCtrl.waitingMessage === 'Waiting for host to start...');

  const soloHostCtrl = computeStartGameControls({
    roomId: 'ABC234',
    roomRole: 'host',
    isGameStarted: false,
    seatedCount: 1,
    isStarting: false,
  });
  check('UI (Solo Host): button disabled when < 2 players',
    soloHostCtrl.isHost === true &&
    soloHostCtrl.canStart === false &&
    soloHostCtrl.isDisabled === true);

  const readyHostCtrl = computeStartGameControls({
    roomId: 'ABC234',
    roomRole: 'host',
    isGameStarted: false,
    seatedCount: 2,
    isStarting: false,
  });
  check('UI (Ready Host): button enabled when 2+ players seated',
    readyHostCtrl.isHost === true &&
    readyHostCtrl.canStart === true &&
    readyHostCtrl.isDisabled === false &&
    readyHostCtrl.buttonLabel === 'Start Game');

  // =========================================================================
  // PART 2: Lobby creation & solo start refusal
  // =========================================================================
  console.log('\n--- Part 2: Solo start refusal ---');
  const hostA = track(await connect());
  const created = await emitAck(hostA, 'room:create', { name: 'HostAlice' });
  const roomId = created && created.roomId;
  const tokenHost = created && created.token;
  check('setup: host created room', !!(created && created.ok && roomId && tokenHost));

  const idHost = await emitAck(hostA, 'player:identify', { roomId, token: tokenHost, playerId: 1, name: 'HostAlice' });
  check('setup: host identified as Player 1', !!(idHost && idHost.ok && idHost.playerId === 1));

  const soloStart = await emitAck(hostA, 'game:start', {});
  check('solo host cannot start with 1 player (NOT_ENOUGH_PLAYERS)',
    !!(soloStart && soloStart.ok === false && soloStart.code === 'NOT_ENOUGH_PLAYERS'),
    JSON.stringify(soloStart));

  // Guest joins
  const guestB = track(await connect());
  const joined = await emitAck(guestB, 'room:join', { roomId, name: 'GuestBob' });
  const tokenGuest = joined && joined.token;
  check('setup: guest joined room', !!(joined && joined.ok && tokenGuest));
  const idGuest = await emitAck(guestB, 'player:identify', { roomId, token: tokenGuest, playerId: 2, name: 'GuestBob' });
  check('setup: guest identified as Player 2', !!(idGuest && idGuest.ok && idGuest.playerId === 2));

  // =========================================================================
  // PART 3: Guest start attempts & forged events rejected
  // =========================================================================
  console.log('\n--- Part 3: Guest start attempts & forged events rejected ---');

  let hostSawPrematureStart = null;
  hostA.once('game:started', (d) => { hostSawPrematureStart = d; });

  const guestStartRes = await emitAck(guestB, 'game:start', {});
  check('guest game:start rejected with NOT_HOST',
    !!(guestStartRes && guestStartRes.ok === false && guestStartRes.code === 'NOT_HOST'),
    JSON.stringify(guestStartRes));

  // Forged payload claiming host role / host playerId
  const forgedGuestStart = await emitAck(guestB, 'game:start', {
    isHost: true,
    role: 'host',
    playerId: 1,
    hostToken: 'fake-token',
  });
  check('forged guest game:start payload rejected with NOT_HOST',
    !!(forgedGuestStart && forgedGuestStart.ok === false && forgedGuestStart.code === 'NOT_HOST'),
    JSON.stringify(forgedGuestStart));

  // Forged server-only `game:started` event emitted by guest
  guestB.emit('game:started', { isGameStarted: true, currentTurnPlayerId: 2 });
  await sleep(300);
  check('forged guest game:started broadcast never reached host', hostSawPrematureStart === null);

  // Clean up listener
  hostA.removeAllListeners('game:started');

  // Verify room is STILL not started
  let state = await syncState(hostA);
  check('room remains isGameStarted=false after guest attempts', state && state.isGameStarted === false);

  // =========================================================================
  // PART 4: Settings remain unchanged by guest & editable by host until start
  // =========================================================================
  console.log('\n--- Part 4: Settings remain unchanged until host updates/starts ---');

  const guestSettingsAttempt = await emitAck(guestB, 'room:update-settings', {
    settings: { fastMode: true, enableAuction: false },
  });
  check('guest cannot modify settings before start (NOT_HOST)',
    !!(guestSettingsAttempt && guestSettingsAttempt.ok === false && guestSettingsAttempt.code === 'NOT_HOST'));

  state = await syncState(hostA);
  check('settings unchanged after guest attempt (fastMode=false, enableAuction=true)',
    state && state.settings && state.settings.fastMode === false && state.settings.enableAuction === true);

  const hostSettingsUpdate = await emitAck(hostA, 'room:update-settings', {
    settings: { fastMode: true, enableAuction: false, restHouseMode: 'rest' },
  });
  check('host updates settings before start',
    !!(hostSettingsUpdate && hostSettingsUpdate.ok && hostSettingsUpdate.settings.fastMode === true && hostSettingsUpdate.settings.enableAuction === false));

  // =========================================================================
  // PART 5: Refresh / Reconnect BEFORE start preserves host/guest roles & unstarted state
  // =========================================================================
  console.log('\n--- Part 5: Refresh/reconnect before start preserves roles & unstarted state ---');

  const guestB2 = track(await connect());
  const rejoinGuestBefore = await emitAck(guestB2, 'player:rejoin', { roomId, token: tokenGuest });
  check('guest rejoin before start succeeds', !!(rejoinGuestBefore && rejoinGuestBefore.ok && rejoinGuestBefore.rejoined));
  check('guest remains guest after refresh/reconnect',
    rejoinGuestBefore.role === 'guest' &&
    rejoinGuestBefore.isHost === false &&
    rejoinGuestBefore.playerState.role === 'guest' &&
    rejoinGuestBefore.playerState.isGameStarted === false);

  const restoredGuestBefore = computeRestoredState(rejoinGuestBefore.playerState);
  check('UI (Guest reconnect before start): role=guest, isGameStarted=false',
    restoredGuestBefore.role === 'guest' && restoredGuestBefore.isGameStarted === false);

  // Reconnected guest STILL cannot start game
  const reconnectedGuestStart = await emitAck(guestB2, 'game:start', {});
  check('reconnected guest still rejected on game:start (NOT_HOST)',
    !!(reconnectedGuestStart && reconnectedGuestStart.ok === false && reconnectedGuestStart.code === 'NOT_HOST'));

  // Host refreshes/reconnects on a brand-new socket
  const hostA2 = track(await connect());
  const rejoinHostBefore = await emitAck(hostA2, 'player:rejoin', { roomId, token: tokenHost });
  check('host rejoin before start succeeds', !!(rejoinHostBefore && rejoinHostBefore.ok && rejoinHostBefore.rejoined));
  check('host preserves host authority after refresh/reconnect',
    rejoinHostBefore.role === 'host' &&
    rejoinHostBefore.isHost === true &&
    rejoinHostBefore.playerState.role === 'host' &&
    rejoinHostBefore.playerState.isGameStarted === false);

  const restoredHostBefore = computeRestoredState(rejoinHostBefore.playerState);
  check('UI (Host reconnect before start): role=host, isGameStarted=false',
    restoredHostBefore.role === 'host' && restoredHostBefore.isGameStarted === false);

  // =========================================================================
  // PART 6: Reconnected host starts game -> ALL clients transition simultaneously
  // =========================================================================
  console.log('\n--- Part 6: Host starts game -> all players transition together ---');

  const hostStartedPromise = waitFor(hostA2, 'game:started');
  const guestStartedPromise = waitFor(guestB2, 'game:started');

  const startAck = await emitAck(hostA2, 'game:start', {});
  check('reconnected host game:start succeeds', !!(startAck && startAck.ok && startAck.state && startAck.state.isGameStarted === true), JSON.stringify(startAck));

  const hostEvt = await hostStartedPromise;
  const guestEvt = await guestStartedPromise;

  check('host received game:started broadcast', !!(hostEvt && hostEvt.isGameStarted === true));
  check('guest received game:started broadcast simultaneously', !!(guestEvt && guestEvt.isGameStarted === true));
  const chosenStarter = hostEvt && hostEvt.currentTurnPlayerId;
  check('host and guest received identical random startingPlayerId, turn order & hostPlayerId',
    hostEvt && guestEvt &&
    (chosenStarter === 1 || chosenStarter === 2) &&
    hostEvt.startingPlayerId === chosenStarter &&
    guestEvt.startingPlayerId === chosenStarter &&
    guestEvt.currentTurnPlayerId === chosenStarter &&
    hostEvt.hostPlayerId === 1 &&
    guestEvt.hostPlayerId === 1 &&
    hostEvt.turnDeadline === guestEvt.turnDeadline &&
    typeof hostEvt.turnDeadline === 'number');
  check('host and guest received identical locked settings',
    hostEvt && guestEvt &&
    hostEvt.settings.fastMode === true &&
    guestEvt.settings.fastMode === true &&
    hostEvt.settings.enableAuction === false &&
    guestEvt.settings.enableAuction === false &&
    hostEvt.settings.restHouseMode === 'rest' &&
    guestEvt.settings.restHouseMode === 'rest');

  // Verify frontend authoritative start state extractor for BOTH clients
  const hostUiStart = extractAuthoritativeStartState(hostEvt);
  const guestUiStart = extractAuthoritativeStartState(guestEvt);
  check('UI (Host & Guest): extractAuthoritativeStartState transitions both to started state with same starter',
    !!(hostUiStart && guestUiStart &&
      hostUiStart.isGameStarted === true &&
      guestUiStart.isGameStarted === true &&
      hostUiStart.currentTurnPlayerId === chosenStarter &&
      guestUiStart.currentTurnPlayerId === chosenStarter &&
      hostUiStart.startingPlayerId === chosenStarter &&
      guestUiStart.startingPlayerId === chosenStarter &&
      hostUiStart.players.length === 2 &&
      guestUiStart.players.length === 2));

  // Settings are now locked even for the host
  const postStartSettings = await emitAck(hostA2, 'room:update-settings', {
    settings: { fastMode: false },
  });
  check('settings locked after start (GAME_STARTED)',
    !!(postStartSettings && postStartSettings.ok === false && postStartSettings.code === 'GAME_STARTED'));

  // =========================================================================
  // PART 7: Game starts ONLY ONCE (duplicate start rejected)
  // =========================================================================
  console.log('\n--- Part 7: Game starts only once ---');

  let duplicateBroadcastCount = 0;
  hostA2.on('game:started', () => { duplicateBroadcastCount += 1; });
  guestB2.on('game:started', () => { duplicateBroadcastCount += 1; });

  const secondStartAck = await emitAck(hostA2, 'game:start', {});
  await sleep(300);

  check('second game:start from host rejected with GAME_ALREADY_STARTED',
    !!(secondStartAck && secondStartAck.ok === false && secondStartAck.code === 'GAME_ALREADY_STARTED'),
    JSON.stringify(secondStartAck));
  check('no duplicate game:started broadcast emitted on second start attempt',
    duplicateBroadcastCount === 0, `count=${duplicateBroadcastCount}`);

  // =========================================================================
  // PART 8: Refresh / Reconnect AFTER start preserves started state & roles
  // =========================================================================
  console.log('\n--- Part 8: Refresh/reconnect after start preserves started state & roles ---');

  const hostA3 = track(await connect());
  const rejoinHostAfter = await emitAck(hostA3, 'player:rejoin', { roomId, token: tokenHost });
  check('host rejoin after start preserves isGameStarted=true, role=host, and startingPlayerId',
    !!(rejoinHostAfter && rejoinHostAfter.ok &&
      rejoinHostAfter.role === 'host' &&
      rejoinHostAfter.isHost === true &&
      rejoinHostAfter.playerState.isGameStarted === true &&
      rejoinHostAfter.playerState.currentTurnPlayerId === chosenStarter &&
      rejoinHostAfter.playerState.startingPlayerId === chosenStarter &&
      rejoinHostAfter.playerState.settings.fastMode === true));

  const guestB3 = track(await connect());
  const rejoinGuestAfter = await emitAck(guestB3, 'player:rejoin', { roomId, token: tokenGuest });
  check('guest rejoin after start preserves isGameStarted=true, role=guest, and startingPlayerId',
    !!(rejoinGuestAfter && rejoinGuestAfter.ok &&
      rejoinGuestAfter.role === 'guest' &&
      rejoinGuestAfter.isHost === false &&
      rejoinGuestAfter.playerState.isGameStarted === true &&
      rejoinGuestAfter.playerState.currentTurnPlayerId === chosenStarter &&
      rejoinGuestAfter.playerState.startingPlayerId === chosenStarter &&
      rejoinGuestAfter.playerState.settings.fastMode === true));

  const restoredHostAfter = computeRestoredState(rejoinHostAfter.playerState);
  const restoredGuestAfter = computeRestoredState(rejoinGuestAfter.playerState);
  check('UI (Reconnect after start): both restore isGameStarted=true with accurate roles',
    restoredHostAfter.isGameStarted === true &&
    restoredHostAfter.role === 'host' &&
    restoredGuestAfter.isGameStarted === true &&
    restoredGuestAfter.role === 'guest');

  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  await cleanup(roomId);
  process.exit(failed === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error('TEST ERROR:', err && err.message, err && err.stack);
  await cleanup();
  process.exit(2);
});
