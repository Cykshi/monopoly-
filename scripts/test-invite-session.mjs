// ================= INVITE LINK & SESSION RESOLUTION REGRESSION SUITE =================
//
// Headlessly tests frontend/lib/invite-session.ts and verifies frontend/app/page.tsx
// wiring for the invitation-link landing page flow:
//   1. Opening an invite link with no active session (?room=, ?code=, ?join=)
//   2. Room code auto-population & normalization
//   3. Name entry remains visible/editable and NEVER triggers auto-join
//   4. Join button glow/highlight state when invite room code is populated
//   5. Joining only happens after clicking Join (no auto-join effect)
//   6. Existing active-session refresh (same room or root URL) restores session
//   7. Opening an invite link for a DIFFERENT room takes precedence over old session
//   8. Manually entered room codes behave normally (not invite-highlighted)
//
// Run: node scripts/test-invite-session.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const inviteSessionSource = readFileSync(join(__dirname, '../frontend/lib/invite-session.ts'), 'utf8');
const pageSource = readFileSync(join(__dirname, '../frontend/app/page.tsx'), 'utf8');

// Strip TypeScript annotations to evaluate pure helpers directly in Node
const jsSource = inviteSessionSource
  .replace(/export interface[\s\S]*?}\r?\n/g, '')
  .replace(/export function /g, 'function ')
  .replace(/: LandingSessionParams/g, '')
  .replace(/: LandingSessionResolution/g, '')
  .replace(/: JoinButtonParams/g, '')
  .replace(/: JoinButtonState/g, '')
  .replace(/: string \| null/g, '')
  .replace(/: string/g, '')
  + '\nexports.parseUrlRoomParam = parseUrlRoomParam; exports.resolveLandingSessionState = resolveLandingSessionState; exports.computeJoinButtonState = computeJoinButtonState;';

const mod = {};
new Function('exports', jsSource)(mod);
const { parseUrlRoomParam, resolveLandingSessionState, computeJoinButtonState } = mod;

let total = 0;
let failed = 0;

function check(name, pass, detail = '') {
  total++;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
}

console.log('=== INVITE LINK & SESSION RESOLUTION REGRESSION TESTS ===\n');

// ---------------------------------------------------------------------------
// 1. URL ROOM CODE EXTRACTION & NORMALIZATION
// ---------------------------------------------------------------------------
console.log('--- 1. URL ROOM CODE EXTRACTION ---');

check('extracts ?room= code and uppercases it',
  parseUrlRoomParam('?room=ab23cd') === 'AB23CD');

check('extracts ?code= alias',
  parseUrlRoomParam('?code=XY789Z') === 'XY789Z');

check('extracts ?join= alias',
  parseUrlRoomParam('?join=k9m4p2') === 'K9M4P2');

check('strips invalid characters (0, 1, symbols) and caps at 6 chars',
  parseUrlRoomParam('?room=ab-23cd99') === 'AB23CD');

check('returns null when no invite query param is present',
  parseUrlRoomParam('') === null && parseUrlRoomParam('?foo=bar') === null);

// ---------------------------------------------------------------------------
// 2. OPENING INVITE LINK WITH NO ACTIVE SESSION
// ---------------------------------------------------------------------------
console.log('\n--- 2. INVITE LINK WITH NO ACTIVE SESSION ---');

const noSessionInvite = resolveLandingSessionState({
  search: '?room=ABC234',
  lastRoom: null,
  getToken: () => null,
});

check('no active session: does NOT enter restore mode',
  noSessionInvite.hasActiveSession === false && noSessionInvite.restoreRoomId === null);

check('no active session: sets pendingInviteCode to extracted room code',
  noSessionInvite.pendingInviteCode === 'ABC234');

check('no active session: auto-populates initialJoinCode with room code',
  noSessionInvite.initialJoinCode === 'ABC234');

check('no active session: NEVER auto-joins (shouldAutoJoin === false)',
  noSessionInvite.shouldAutoJoin === false);

// ---------------------------------------------------------------------------
// 3. JOIN BUTTON HIGHLIGHT & NAME ENTRY GATING
// ---------------------------------------------------------------------------
console.log('\n--- 3. JOIN BUTTON HIGHLIGHT & NAME ENTRY GATING ---');

const inviteBeforeName = computeJoinButtonState({
  inviteCode: 'ABC234',
  joinCode: 'ABC234',
  entryName: '',
  isConnected: true,
  lobbyBusy: false,
});

check('invite prefilled before typing name: Join button is highlighted',
  inviteBeforeName.isInvitePrefilled === true && inviteBeforeName.isHighlighted === true);

check('invite prefilled before typing name: Join button stays disabled until name is entered',
  inviteBeforeName.disabled === true && inviteBeforeName.isReadyToJoin === false);

check('invite prefilled before typing name: label indicates invited room',
  inviteBeforeName.label === 'Join Invited Room');

const inviteAfterName = computeJoinButtonState({
  inviteCode: 'ABC234',
  joinCode: 'ABC234',
  entryName: 'BobGuest',
  isConnected: true,
  lobbyBusy: false,
});

check('invite prefilled after entering name: Join button stays highlighted AND becomes enabled',
  inviteAfterName.isHighlighted === true && inviteAfterName.disabled === false && inviteAfterName.isReadyToJoin === true);

const manualCode = computeJoinButtonState({
  inviteCode: null,
  joinCode: 'XYZ789',
  entryName: 'ManualPlayer',
  isConnected: true,
  lobbyBusy: false,
});

check('manually entered room code: Join button is NOT invite-highlighted and uses normal "Join" label',
  manualCode.isInvitePrefilled === false && manualCode.isHighlighted === false && manualCode.label === 'Join' && manualCode.disabled === false);

const editedCode = computeJoinButtonState({
  inviteCode: 'ABC234',
  joinCode: 'XYZ789',
  entryName: 'BobGuest',
  isConnected: true,
  lobbyBusy: false,
});

check('user edits prefilled room code to a different code: invite highlight clears',
  editedCode.isInvitePrefilled === false && editedCode.isHighlighted === false && editedCode.label === 'Join');

// ---------------------------------------------------------------------------
// 4. ACTIVE SESSION REFRESH / RECONNECT
// ---------------------------------------------------------------------------
console.log('\n--- 4. ACTIVE SESSION REFRESH & RECONNECT ---');

const tokens = { ABC234: 'tok-abc', OLD555: 'tok-old' };
const getToken = (room) => tokens[room] || null;

const refreshSameRoom = resolveLandingSessionState({
  search: '?room=ABC234',
  lastRoom: 'ABC234',
  getToken,
});

check('refresh on same room URL with valid token: restores active session',
  refreshSameRoom.hasActiveSession === true &&
  refreshSameRoom.restoreRoomId === 'ABC234' &&
  refreshSameRoom.restoreToken === 'tok-abc');

check('refresh on same room URL: does NOT treat own room as a new invite',
  refreshSameRoom.pendingInviteCode === null && refreshSameRoom.initialJoinCode === '');

const refreshRootUrl = resolveLandingSessionState({
  search: '',
  lastRoom: 'ABC234',
  getToken,
});

check('refresh on root URL with active session: restores lastRoom session',
  refreshRootUrl.hasActiveSession === true &&
  refreshRootUrl.restoreRoomId === 'ABC234' &&
  refreshRootUrl.restoreToken === 'tok-abc' &&
  refreshRootUrl.pendingInviteCode === null);

// ---------------------------------------------------------------------------
// 5. DIFFERENT-ROOM INVITE WHILE HOLDING AN OLD SESSION
// ---------------------------------------------------------------------------
console.log('\n--- 5. DIFFERENT-ROOM INVITE PRECEDENCE ---');

const diffRoomInvite = resolveLandingSessionState({
  search: '?room=NEW999',
  lastRoom: 'OLD555',
  getToken,
});

check('different-room invite with no token for new room: does NOT restore old session',
  diffRoomInvite.hasActiveSession === false &&
  diffRoomInvite.restoreRoomId === null &&
  diffRoomInvite.restoreToken === null);

check('different-room invite: pre-populates new room code and sets pendingInviteCode',
  diffRoomInvite.pendingInviteCode === 'NEW999' &&
  diffRoomInvite.initialJoinCode === 'NEW999');

check('different-room invite: NEVER auto-joins',
  diffRoomInvite.shouldAutoJoin === false);

// ---------------------------------------------------------------------------
// 6. FRONTEND PAGE WIRING SAFEGUARDS
// ---------------------------------------------------------------------------
console.log('\n--- 6. FRONTEND PAGE.TSX WIRING SAFEGUARDS ---');

check('page.tsx has NO autoJoinAttemptedRef or auto-join effect',
  !pageSource.includes('autoJoinAttemptedRef'));

check('page.tsx uses resolveLandingSessionState and computeJoinButtonState',
  pageSource.includes('resolveLandingSessionState') && pageSource.includes('computeJoinButtonState'));

check('page.tsx exposes data-invite-highlighted and invite-join-glow on the Join button',
  pageSource.includes('data-invite-highlighted') && pageSource.includes('invite-join-glow'));

check('page.tsx keeps #lobby-name input without disabled/readOnly attributes',
  pageSource.includes('id="lobby-name"') && !/id="lobby-name"[\s\S]{0,250}(disabled|readOnly)/.test(pageSource));

console.log(`\n${total - failed}/${total} checks passed`);
process.exit(failed === 0 ? 0 : 1);
