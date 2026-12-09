// Reclaim — remote MCP endpoint: implementation.
//
// The entry point and the security model live in index.ts. This module holds
// everything else so it can be tested without serving.

import {
  createClient,
  type SupabaseClient,
} from "https://esm.sh/@supabase/supabase-js@2";
import {
  createMcpHandler,
  McpServer,
} from "npm:@modelcontextprotocol/server@2.4.0";
import { z } from "npm:zod@4";
import {
  type Db,
  getTransaction,
  listAccounts,
  listTransactions,
  searchHsaCandidates,
  suggestHsaStatus,
  suggestionsEnabled,
  ToolInputError,
} from "./tools.ts";

// ── Configuration ───────────────────────────────────────────────────────────

const SERVER_INFO = { name: "reclaim", version: "1.0.0" };

/** Public base URL of the Supabase project (no trailing slash). */
function projectUrl(): string {
  return (
    Deno.env.get("MCP_PUBLIC_URL") ??
    Deno.env.get("SUPABASE_URL") ??
    ""
  ).replace(/\/+$/, "");
}

export function resourceUrl(): string {
  return `${projectUrl()}/functions/v1/mcp`;
}

export function resourceMetadataUrl(): string {
  return `${resourceUrl()}/oauth-protected-resource`;
}

// Browser origins allowed to call at all. Requests with no Origin header
// (servers, native clients) are always allowed through to the auth check.
const allowedOrigins = [
  "https://wellth-ai.app",
  "https://www.wellth-ai.app",
  "https://claude.ai",
  Deno.env.get("ALLOWED_ORIGIN"),
].filter(Boolean) as string[];

// ── Responses ───────────────────────────────────────────────────────────────

function json(body: unknown, status = 200, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}

export function unauthorized(description: string): Response {
  return json({ error: "unauthorized", error_description: description }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl()}", error="invalid_token", error_description="${description}"`,
  });
}

/** RFC 9728 OAuth 2.0 Protected Resource Metadata. Public by design. */
export function protectedResourceMetadata(): Response {
  return json(
    {
      resource: resourceUrl(),
      authorization_servers: [`${projectUrl()}/auth/v1`],
      bearer_methods_supported: ["header"],
      resource_name: "Reclaim",
      resource_documentation: "https://www.wellth-ai.app",
    },
    200,
    { "Cache-Control": "public, max-age=3600" },
  );
}

// ── Authentication ──────────────────────────────────────────────────────────

export interface AuthContext {
  userId: string;
  clientId: string;
  db: SupabaseClient;
}

/** Reads one claim from a JWT that getUser() has already verified. */
function jwtClaim(token: string, claim: string): unknown {
  try {
    const payload = token.split(".")[1];
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(padded))[claim];
  } catch {
    return undefined;
  }
}

export async function authenticateBearer(
  req: Request,
): Promise<AuthContext | Response> {
  const header = req.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return unauthorized("Sign in to Reclaim to use this connector.");
  const token = match[1];

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    },
  );

  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(token);
  if (error || !user) return unauthorized("Session expired or revoked.");

  const clientId = jwtClaim(token, "client_id");
  if (typeof clientId !== "string" || clientId.length === 0) {
    // A plain browser session token. Refused so every call is attributable
    // to a connector grant the user approved and can revoke.
    return unauthorized("This endpoint accepts connector sign-ins only.");
  }

  return { userId: user.id, clientId, db: supabase };
}

// ── Tool plumbing ───────────────────────────────────────────────────────────

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function countOf(value: unknown): number | null {
  if (value === null || value === undefined) return 0;
  if (typeof value !== "object") return 1;
  const v = value as Record<string, unknown>;
  for (const key of ["transactions", "accounts"]) {
    if (Array.isArray(v[key])) return (v[key] as unknown[]).length;
  }
  if (Array.isArray(v.likely) && Array.isArray(v.maybe)) {
    return v.likely.length + v.maybe.length;
  }
  return 1;
}

/**
 * Wraps one tool call with the rate limit and the audit ledger. Input errors
 * are returned verbatim (the assistant can fix them); anything else becomes a
 * generic message, with only the tool name and error code logged.
 */
export async function runTool(
  ctx: { db: Db; clientId: string },
  tool: string,
  fn: () => Promise<unknown>,
): Promise<ToolResult> {
  const started = Date.now();
  const { data: callId, error: limitErr } = await ctx.db.rpc(
    "mcp_begin_tool_call",
    { p_tool: tool, p_client_id: ctx.clientId },
  );
  if (limitErr) {
    console.error(`[mcp] ${tool}: ledger unavailable`, limitErr.code ?? "");
    return errorResult(
      "Reclaim is temporarily unavailable. Try again shortly.",
    );
  }
  if (!callId) {
    return errorResult(
      "Rate limit reached (60 calls a minute, 2,000 a day). Wait a minute and try again.",
    );
  }

  const finish = (status: "ok" | "error" | "denied", count: number | null) =>
    ctx.db.rpc("mcp_finish_tool_call", {
      p_id: callId,
      p_status: status,
      p_result_count: count,
      p_duration_ms: Date.now() - started,
    });

  try {
    const value = await fn();
    await finish("ok", countOf(value));
    return textResult(value);
  } catch (err) {
    if (err instanceof ToolInputError) {
      await finish("denied", null);
      return errorResult(err.message);
    }
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code: unknown }).code)
        : err instanceof Error
          ? err.name
          : "unknown";
    console.error(`[mcp] ${tool} failed`, code);
    await finish("error", null);
    return errorResult("Something went wrong reading your data. Try again.");
  }
}

// ── Input schemas ───────────────────────────────────────────────────────────

const date = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe(`${what} (YYYY-MM-DD, inclusive)`);
const uuid = (what: string) => z.string().uuid().describe(what);

export const schemas = {
  list_transactions: z.object({
    start_date: date("First day of the range"),
    end_date: date("Last day of the range"),
    account_id: uuid("Only this account (an id from list_accounts)").optional(),
    merchant: z
      .string()
      .min(1)
      .max(64)
      .describe("Merchant name contains this text, e.g. 'walgreens'")
      .optional(),
    category: z
      .string()
      .min(1)
      .max(64)
      .describe(
        "Plaid category: a primary like MEDICAL, a detailed one like MEDICAL_PHARMACIES_AND_SUPPLEMENTS, or Reclaim's own category such as 'medical'",
      )
      .optional(),
    min_amount: z
      .number()
      .nonnegative()
      .describe("Minimum amount in dollars")
      .optional(),
    max_amount: z
      .number()
      .nonnegative()
      .describe("Maximum amount in dollars")
      .optional(),
    cursor: z
      .string()
      .max(512)
      .describe("next_cursor from the previous page")
      .optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .describe("Page size, default 50")
      .optional(),
  }),
  get_transaction: z.object({ id: uuid("Transaction id") }),
  list_accounts: z.object({}),
  search_hsa_candidates: z.object({
    start_date: date("First day of the range"),
    end_date: date("Last day of the range"),
  }),
  set_hsa_status: z.object({
    id: uuid("Transaction id"),
    status: z
      .enum(["eligible", "ineligible"])
      .describe("Your suggestion; the user confirms it in Reclaim"),
    note: z
      .string()
      .max(500)
      .describe(
        "Short reason shown to the user, e.g. 'Prescription at CVS pharmacy'",
      )
      .optional(),
  }),
};

// ── Server ──────────────────────────────────────────────────────────────────

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

export async function buildServer(ctx: AuthContext): Promise<McpServer> {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      "Reclaim holds this user's bank transactions and HSA records. Amounts are in US dollars. " +
      "Use search_hsa_candidates to find spending worth checking for HSA eligibility, get_transaction for receipts and line items. " +
      "Tiers are hints, not eligibility decisions. Only the user confirms an expense, inside Reclaim.",
  });
  const db = ctx.db as unknown as Db;
  const run = (tool: string, fn: () => Promise<unknown>) =>
    runTool({ db, clientId: ctx.clientId }, tool, fn);

  server.registerTool(
    "list_transactions",
    {
      title: "List transactions",
      description:
        "List the user's transactions in a date range, newest first, with optional filters. Paginated: pass next_cursor back as cursor for the next page.",
      inputSchema: schemas.list_transactions,
      annotations: READ_ONLY,
    },
    (args) =>
      run("list_transactions", () => listTransactions(db, ctx.userId, args)),
  );

  server.registerTool(
    "get_transaction",
    {
      title: "Get transaction",
      description:
        "Full detail for one transaction, including its linked expense, attached documents and receipt line items when present.",
      inputSchema: schemas.get_transaction,
      annotations: READ_ONLY,
    },
    ({ id }) =>
      run("get_transaction", async () => {
        const txn = await getTransaction(db, ctx.userId, id);
        if (!txn) throw new ToolInputError("No transaction with that id.");
        return txn;
      }),
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description:
        "The user's connected bank accounts: institution, name, type, last 4 digits, and whether it is an HSA.",
      inputSchema: schemas.list_accounts,
      annotations: READ_ONLY,
    },
    () => run("list_accounts", () => listAccounts(db, ctx.userId)),
  );

  server.registerTool(
    "search_hsa_candidates",
    {
      title: "Find possible HSA-eligible spending",
      description:
        "Scan a date range for spending that may be HSA-eligible. 'likely' = pharmacy, medical, dental, vision, lab or hospital merchant or category; 'maybe' = stores like Walmart, Target, Costco or Amazon whose baskets sometimes hold OTC health items. Each result says why.",
      inputSchema: schemas.search_hsa_candidates,
      annotations: READ_ONLY,
    },
    (args) =>
      run("search_hsa_candidates", () =>
        searchHsaCandidates(db, ctx.userId, args),
      ),
  );

  // The one write. Only offered when the user has switched it on in Reclaim
  // Settings; the database function checks the switch again regardless.
  if (await suggestionsEnabled(db, ctx.userId)) {
    server.registerTool(
      "set_hsa_status",
      {
        title: "Suggest HSA status",
        description:
          "Suggest whether a transaction is an HSA-eligible healthcare expense. This does NOT decide anything: the suggestion appears in the user's Reclaim review queue with your note, and only the user's confirmation creates an expense.",
        inputSchema: schemas.set_hsa_status,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) =>
        run("set_hsa_status", async () => {
          const outcome = await suggestHsaStatus(db, args, ctx.clientId);
          switch (outcome) {
            case "suggested":
              return {
                ok: true,
                message:
                  "Suggestion saved. It is waiting in the user's review queue for them to confirm.",
              };
            case "disabled":
              throw new ToolInputError(
                "Suggestions are turned off. The user can turn them on in Reclaim → Settings → Claude connector.",
              );
            case "already_decided":
              throw new ToolInputError(
                "The user has already decided this transaction, so no suggestion was saved.",
              );
            default:
              throw new ToolInputError("No transaction with that id.");
          }
        }),
    );
  }

  return server;
}

// ── HTTP entry ──────────────────────────────────────────────────────────────

/** Path after the function name: "" for the endpoint itself. */
function subPath(url: URL): string {
  const m = /\/mcp(\/.*)?$/.exec(url.pathname.replace(/\/+$/, ""));
  return m?.[1] ?? "";
}

export type Authenticator = (req: Request) => Promise<AuthContext | Response>;

/**
 * The whole HTTP surface. `authenticate` is injected so tests can exercise
 * routing and refusal paths without a live Supabase project; production
 * passes authenticateBearer (see index.ts).
 */
export async function handle(
  req: Request,
  authenticate: Authenticator,
): Promise<Response> {
  const origin = req.headers.get("origin");
  if (origin && !allowedOrigins.includes(origin)) {
    return json({ error: "forbidden_origin" }, 403);
  }

  const path = subPath(new URL(req.url));
  if (
    path === "/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource"
  ) {
    if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    return protectedResourceMetadata();
  }
  if (path !== "") return json({ error: "not_found" }, 404);

  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  try {
    const handler = createMcpHandler(() => buildServer(auth), {
      onerror: (error: unknown) =>
        console.error(
          "[mcp] request failed",
          error instanceof Error ? error.name : "unknown",
        ),
    });
    return await handler.fetch(req);
  } catch (error) {
    console.error(
      "[mcp] Error:",
      error instanceof Error ? error.message : "unknown",
    );
    return json(
      { error: "An unexpected error occurred. Please try again." },
      500,
    );
  }
}
