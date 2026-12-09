// Reclaim — remote MCP endpoint (Claude custom connector).
//
// Lets a signed-in user connect Claude (claude.ai → Settings → Connectors →
// Add custom connector) to their own Reclaim data, so Claude can read their
// transactions and help find HSA-eligible spending. Streamable HTTP on the
// official MCP TypeScript SDK (@modelcontextprotocol/server), stateless: one
// McpServer per request. Implementation in server.ts; tools in tools.ts.
//
// URL: https://<project-ref>.supabase.co/functions/v1/mcp
//
// ── Security model ──────────────────────────────────────────────────────────
//
//   SECURITY-EXEMPTION(user-jwt): authenticateBearer
//   SECURITY-EXEMPTION(cors): server-to-server
//
// user-jwt: the gateway's JWT check is off for this function because MCP
//   clients discover how to sign in by calling the endpoint WITHOUT a token —
//   first to get a 401 carrying `WWW-Authenticate: Bearer resource_metadata=…`,
//   then to fetch that public metadata document. Both must reach this code.
//   Every other request goes through authenticateBearer(), which calls
//   supabase.auth.getUser() on the bearer token (so a revoked session or a
//   revoked connector grant is refused at once, not at token expiry) and
//   returns 401 on any failure. A POST with no token gets 401, as the deploy
//   workflow's probe expects of every function.
//
// cors: the caller is Anthropic's servers (claude.ai connectors) or a native
//   MCP client, never a web page, so no CORS headers are sent. A request
//   carrying a browser Origin outside the allowlist is refused with 403, as the
//   MCP transport spec requires (DNS-rebinding protection).
//
// Tokens come from Supabase Auth's OAuth 2.1 server after the user approves
//   the client on /oauth/consent in the web app. Only tokens with a
//   `client_id` claim (OAuth-issued, not a browser session) are accepted, so
//   every logged call is attributable to a grant the user can revoke.
//
// Scoping: reads use a client built from the caller's own token and the anon
//   key, so RLS applies, and every query also filters on the verified user id
//   (tools.ts). The service-role key is never used here.
//
// Rate limit + audit: every tool call goes through mcp_begin_tool_call /
//   mcp_finish_tool_call (60/min, 2,000/day per user). The ledger stores tool
//   name, status, row count and duration — never arguments or results.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { authenticateBearer, handle } from "./server.ts";

serve((req) => handle(req, (r) => authenticateBearer(r)));
