// Run with `npm test` (node --test). Claude connector consent flow.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  consentPathFor,
  isSafeRedirect,
  isValidAuthorizationId,
  PENDING_CONSENT_KEY,
  takePendingConsentPath,
} from "./oauthConsentPath.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const m = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    removeItem: (k: string) => void m.delete(k),
    has: (k: string) => m.has(k),
  };
}

test("a parked authorization id brings the user back to consent after sign-in", () => {
  const s = memoryStorage({ [PENDING_CONSENT_KEY]: "abc123-DEF_456" });
  assert.equal(
    takePendingConsentPath(s),
    "/oauth/consent?authorization_id=abc123-DEF_456",
  );
  assert.equal(s.has(PENDING_CONSENT_KEY), false);
});

test("nothing parked means the normal post-sign-in destination", () => {
  assert.equal(takePendingConsentPath(memoryStorage()), null);
});

test("a tampered parked value is discarded, never followed", () => {
  for (const bad of ["//evil.example", "x?y=1&z", "../settings", "short"]) {
    const s = memoryStorage({ [PENDING_CONSENT_KEY]: bad });
    assert.equal(takePendingConsentPath(s), null, bad);
    assert.equal(s.has(PENDING_CONSENT_KEY), false);
  }
});

test("authorization ids are validated", () => {
  assert.equal(
    isValidAuthorizationId("0f8fad5b-d9cb-469f-a165-70867728950e"),
    true,
  );
  assert.equal(isValidAuthorizationId("<script>"), false);
  assert.equal(isValidAuthorizationId(null), false);
  assert.equal(consentPathFor("a b"), "/oauth/consent?authorization_id=a%20b");
});

test("only http(s) redirects are followed", () => {
  assert.equal(
    isSafeRedirect("https://claude.ai/api/mcp/auth_callback?code=x"),
    true,
  );
  assert.equal(isSafeRedirect("javascript:alert(1)"), false);
  assert.equal(isSafeRedirect("data:text/html,hi"), false);
  assert.equal(isSafeRedirect(undefined), false);
});
