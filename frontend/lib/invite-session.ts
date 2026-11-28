// ================= INVITE LINK & SESSION RESOLUTION HELPERS =================
// Pure functions for distinguishing genuine room invitations from active-session
// restoration and deriving the landing-page Join button highlight state.
// Decoupled from React and Socket.io so the invite flow can be unit-tested headlessly.

export interface LandingSessionParams {
  search: string;
  lastRoom: string | null;
  getToken: (room: string) => string | null;
}

export interface LandingSessionResolution {
  urlRoom: string | null;
  hasActiveSession: boolean;
  restoreRoomId: string | null;
  restoreToken: string | null;
  pendingInviteCode: string | null;
  initialJoinCode: string;
  shouldAutoJoin: false;
}

export interface JoinButtonParams {
  inviteCode: string | null;
  joinCode: string;
  entryName: string;
  isConnected: boolean;
  lobbyBusy: boolean;
}

export interface JoinButtonState {
  isInvitePrefilled: boolean;
  isHighlighted: boolean;
  isReadyToJoin: boolean;
  disabled: boolean;
  label: string;
}

/**
 * Extracts and normalizes a room code from URL query parameters (?room=, ?code=, or ?join=).
 */
export function parseUrlRoomParam(search: string): string | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search);
    const raw = params.get("room") || params.get("code") || params.get("join");
    if (!raw) return null;
    const normalized = raw.trim().toUpperCase().replace(/[^A-Z2-9]/g, "").slice(0, 6);
    return normalized || null;
  } catch {
    return null;
  }
}

/**
 * Determines whether the browser should restore an existing active session or
 * show the landing page with a pre-filled invitation room code.
 *
 * Rules:
 * - Opening an invite link for a room with NO saved session token ALWAYS lands
 *   on the normal landing page with the room code pre-filled and NEVER auto-joins.
 * - Opening an invite link for a DIFFERENT room (where we have no token) takes
 *   precedence over restoring an older room's session.
 * - Refreshing or reopening a room for which we ALREADY hold a session token
 *   restores that active session via player:rejoin.
 */
export function resolveLandingSessionState(params: LandingSessionParams): LandingSessionResolution {
  const { search, lastRoom, getToken } = params;
  const urlRoom = parseUrlRoomParam(search);

  // Case 1: URL specifies a room code
  if (urlRoom) {
    const urlToken = getToken(urlRoom);
    if (urlToken) {
      // Player already holds a session token for this exact room -> reconnect/restore
      return {
        urlRoom,
        hasActiveSession: true,
        restoreRoomId: urlRoom,
        restoreToken: urlToken,
        pendingInviteCode: null,
        initialJoinCode: "",
        shouldAutoJoin: false,
      };
    }

    // No session token for urlRoom -> genuine invitation.
    // Even if lastRoom has a token, a genuine invite for a different room takes precedence.
    return {
      urlRoom,
      hasActiveSession: false,
      restoreRoomId: null,
      restoreToken: null,
      pendingInviteCode: urlRoom,
      initialJoinCode: urlRoom,
      shouldAutoJoin: false,
    };
  }

  // Case 2: No room code in URL -> check if there is an active stored session to restore
  if (lastRoom) {
    const lastToken = getToken(lastRoom);
    if (lastToken) {
      return {
        urlRoom: null,
        hasActiveSession: true,
        restoreRoomId: lastRoom,
        restoreToken: lastToken,
        pendingInviteCode: null,
        initialJoinCode: "",
        shouldAutoJoin: false,
      };
    }
  }

  // Case 3: Fresh landing page visit with no active session and no invite
  return {
    urlRoom: null,
    hasActiveSession: false,
    restoreRoomId: null,
    restoreToken: null,
    pendingInviteCode: null,
    initialJoinCode: "",
    shouldAutoJoin: false,
  };
}

/**
 * Computes the landing-page Join button state, including highlight/glow status
 * when the room code was populated from an invitation link.
 */
export function computeJoinButtonState(params: JoinButtonParams): JoinButtonState {
  const { inviteCode, joinCode, entryName, isConnected, lobbyBusy } = params;
  const normalizedJoin = joinCode.trim().toUpperCase();
  const normalizedInvite = inviteCode ? inviteCode.trim().toUpperCase() : null;
  const isInvitePrefilled = Boolean(normalizedInvite && normalizedJoin === normalizedInvite);
  const isReadyToJoin = Boolean(isConnected && !lobbyBusy && normalizedJoin && entryName.trim());

  return {
    isInvitePrefilled,
    isHighlighted: isInvitePrefilled,
    isReadyToJoin,
    disabled: !isReadyToJoin,
    label: isInvitePrefilled ? "Join Invited Room" : "Join",
  };
}
