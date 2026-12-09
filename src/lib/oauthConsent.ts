// Calls Supabase Auth's OAuth 2.1 server endpoints for the consent screen and
// the "connected apps" list (Claude connector).
//
// supabase-js 2.58 predates `supabase.auth.oauth.*`, so these are the same
// four HTTP calls that newer SDKs make, sent with the signed-in user's access
// token. Swap for the SDK methods when supabase-js is upgraded.

import { supabase } from "@/integrations/supabase/client";

const AUTH_URL = `${
  import.meta.env.VITE_SUPABASE_URL || "https://placeholder.supabase.co"
}/auth/v1`;
const API_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || "";

export interface OAuthClientInfo {
  id: string;
  name: string;
  uri: string;
  logo_uri: string;
}

export interface OAuthAuthorizationDetails {
  authorization_id: string;
  redirect_uri: string;
  client: OAuthClientInfo;
  user: { id: string; email: string };
  scope: string;
}

export interface OAuthGrant {
  client: OAuthClientInfo;
  scopes: string[];
  granted_at: string;
}

export class NotSignedInError extends Error {}

async function call<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new NotSignedInError("Not signed in");

  const res = await fetch(`${AUTH_URL}${path}`, {
    method,
    headers: {
      apikey: API_KEY,
      Authorization: `Bearer ${session.access_token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`OAuth request failed (${res.status})`);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Either details to show, or — if already approved — where to go next. */
export async function getAuthorizationDetails(
  authorizationId: string,
): Promise<
  | { kind: "consent"; details: OAuthAuthorizationDetails }
  | { kind: "redirect"; redirectUrl: string }
> {
  const data = await call<
    Partial<OAuthAuthorizationDetails> & { redirect_url?: string }
  >("GET", `/oauth/authorizations/${encodeURIComponent(authorizationId)}`);
  if (data?.authorization_id) {
    return { kind: "consent", details: data as OAuthAuthorizationDetails };
  }
  return { kind: "redirect", redirectUrl: data?.redirect_url ?? "" };
}

export async function decideAuthorization(
  authorizationId: string,
  action: "approve" | "deny",
): Promise<string> {
  const data = await call<{ redirect_url?: string }>(
    "POST",
    `/oauth/authorizations/${encodeURIComponent(authorizationId)}/consent`,
    { action },
  );
  return data?.redirect_url ?? "";
}

export async function listGrants(): Promise<OAuthGrant[]> {
  return (await call<OAuthGrant[]>("GET", "/user/oauth/grants")) ?? [];
}

export async function revokeGrant(clientId: string): Promise<void> {
  await call<void>(
    "DELETE",
    `/user/oauth/grants?client_id=${encodeURIComponent(clientId)}`,
  );
}
