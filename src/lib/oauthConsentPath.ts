// Pure helpers for the OAuth consent flow (Claude connector). No browser or
// Supabase imports, so `npm test` can run them under node.
//
// Supabase's OAuth 2.1 server sends the user to /oauth/consent?authorization_id=…
// If they are not signed in, we park the id in sessionStorage, send them
// through /auth, and bring them back afterwards. The id is the only thing
// carried across, and it is validated on both sides, so this can never become
// an open redirect.

export const CONSENT_PATH = "/oauth/consent";
export const PENDING_CONSENT_KEY = "pendingOAuthAuthorizationId";

const AUTHORIZATION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidAuthorizationId(value: unknown): value is string {
  return typeof value === "string" && AUTHORIZATION_ID_RE.test(value);
}

export function consentPathFor(authorizationId: string): string {
  return `${CONSENT_PATH}?authorization_id=${encodeURIComponent(authorizationId)}`;
}

/**
 * Where to go after sign-in: back to a pending consent screen if one was
 * parked, otherwise null. Clears the parked id either way.
 */
export function takePendingConsentPath(
  storage: Pick<Storage, "getItem" | "removeItem">,
): string | null {
  const id = storage.getItem(PENDING_CONSENT_KEY);
  storage.removeItem(PENDING_CONSENT_KEY);
  return isValidAuthorizationId(id) ? consentPathFor(id) : null;
}

/**
 * The OAuth server returns where to send the user next (the client's
 * registered redirect URI plus code/state). Only http(s) is followed.
 */
export function isSafeRedirect(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}
