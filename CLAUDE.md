# CLAUDE.md - Wellth.ai Development Guidelines

> This file is institutional memory for Claude Code and all AI coding agents. It serves as the **operationalized information security policy** for this codebase. Every agent working on this project must follow these rules before committing any code.

## How to Talk to the Project Owner

**The person you are working with is not an engineer.** They are the founder and the product decision-maker. Write every message to them in plain English.

This applies to all conversation, summaries, explanations, and questions. It does **not** apply to code, code comments, or commit messages — those are written for engineers and should stay precise and technical.

**Do this:**

- Lead with what changed for the user or the business, not what changed in the code.
- Spell out a term the first time you use it, or pick a plainer word instead.
- When you need a decision, state the choice, the trade-off, and your recommendation in a few sentences. No decision should require reading code to understand.
- Say what broke and what it meant in practice — "the app was only importing the first 100 transactions, so anyone with more than that was silently missing history" — not just the mechanism.
- Keep file and function names when they're genuinely the subject. Naming `plaidSync.ts` is fine; explaining a change only in terms of type variance is not.

**Avoid:**

- Jargon where a normal word works: prefer "check" over "assertion", "database column" over "generated column" (unless the distinction is the point), "runs before saving" over "BEFORE trigger".
- Acronyms without expansion. MCC, PFC, RLS, RPC, FK — expand on first use in a message.
- Explaining a fix purely in terms of the type system, schema internals, or framework mechanics. Translate it into what a user would have experienced.
- Long code excerpts in a message when a sentence would do.

**When precision genuinely matters** — an IRS rule, a security boundary, a money calculation — be exact, and then add a plain-language sentence saying what it means. Simplicity must never come at the cost of being accurate about regulated behavior, PHI handling, or anything involving someone's money.

---

## External Security Documentation

For third-party security questionnaires (e.g., Plaid, Stripe partner reviews), use the formal policy document at `docs/ACCESS_CONTROL_POLICY.md`. That document is written for external audiences and safe to upload. **Do not upload this CLAUDE.md file** — it contains internal implementation details and code.

---

## Project Overview

**Wellth.ai** is a HIPAA-relevant healthcare expense management platform that helps users:

- Track HSA/FSA accounts and transactions
- Scan and categorize medical receipts via AI OCR
- Connect bank accounts via Plaid to auto-import medical transactions
- Manage reimbursement requests and optimize healthcare spending

**Tech Stack:** React 18 + TypeScript + Vite + Tailwind + Supabase + Stripe + Plaid

---

## Information Security Policy

Wellth.ai handles Protected Health Information (PHI) and Protected Financial Information (PFI). All code contributed to this repository — by humans or AI agents — must comply with the controls below. These are not suggestions; they are requirements.

### Data Classification

| Class      | Definition                      | Examples                                                                | Required Controls                                           |
| ---------- | ------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------- |
| **PHI**    | Protected Health Information    | Diagnoses, treatment dates, provider names linked to a person, EOB data | Never log; never return verbatim to client; encrypt at rest |
| **PFI**    | Protected Financial Information | Plaid access tokens, Stripe customer IDs, bank account numbers          | AES-256-GCM encryption at rest; edge functions only         |
| **PII**    | Personally Identifiable         | Name, email, user ID                                                    | Auth-gated; RLS enforced on every query                     |
| **Public** | No sensitivity                  | Hospital pricing tables, HSA contribution limits                        | No special controls required                                |

---

## Edge Function Security Checklist

**Every new edge function MUST satisfy all of the following before being committed:**

- [ ] **JWT validation** — call `supabase.auth.getUser()` and return 401 if the user is not authenticated. The only exceptions are explicitly documented endpoints that declare a compensating control — see below.
- [ ] **Dynamic CORS** — use `getCorsHeaders(req.headers.get('origin'))` with a whitelist array. Never use `'Access-Control-Allow-Origin': '*'`.
- [ ] **Input validation** — validate the request body with Zod before using any values.
- [ ] **URL validation** — if fetching an external URL from user input, validate scheme (`https:` only) and domain against an explicit allowlist.
- [ ] **Generic error responses** — the catch block returns a generic message to the client and logs details server-side only. Auth errors (401) and input errors (400) may be specific since they are user-actionable.
- [ ] **Least-privilege key** — use `SUPABASE_ANON_KEY` unless a privileged operation (e.g., admin DB write) requires `SUPABASE_SERVICE_ROLE_KEY`.
- [ ] **User ownership check** — when accessing user-owned resources, verify `user_id = auth.uid()` in the query or in code.

### Server-to-server endpoints, and how to declare one

A webhook receiver has no end-user JWT — the caller is another company's server — and no browser origin to whitelist. Forcing `auth.getUser()` and CORS onto one is not achievable, and adding CORS headers to a webhook only widens what can reach it.

Such an endpoint declares its exemption in a header comment, naming the control that stands in:

```typescript
// SECURITY-EXEMPTION(user-jwt): verifyPlaidWebhook
// SECURITY-EXEMPTION(cors): server-to-server
```

**A comment on its own exempts nothing.** `.claude/hooks/done-checks.mjs` requires the named control to appear as an actual call in the same file, so the marker can only point at a real control, never wave a rule away. For `cors` the single accepted value is `server-to-server`. Wildcard CORS (`Access-Control-Allow-Origin: *`) is never exemptible on any endpoint.

Anything exempted must still: verify the caller's signature before doing any work, return 401 when verification fails, and scope every write by a user id it resolved itself — never one taken from the request body. `supabase/functions/plaid-webhook/index.ts` is the worked example.

### Canonical Edge Function Template

```typescript
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { z } from "https://esm.sh/zod@3.22.4";

// ── CORS ──────────────────────────────────────────────────────────────────────
const allowedOrigins = [
  "https://wellth-ai.app",
  "https://www.wellth-ai.app",
  Deno.env.get("ALLOWED_ORIGIN"),
].filter(Boolean);

function getCorsHeaders(requestOrigin: string | null) {
  const origin =
    requestOrigin && allowedOrigins.includes(requestOrigin)
      ? requestOrigin
      : allowedOrigins[1]; // default to www
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Credentials": "true",
  };
}

// ── Input schema ──────────────────────────────────────────────────────────────
const RequestSchema = z.object({
  // define your fields here
});

// ── Handler ───────────────────────────────────────────────────────────────────
serve(async (req) => {
  const corsHeaders = getCorsHeaders(req.headers.get("origin"));
  if (req.method === "OPTIONS")
    return new Response(null, { headers: corsHeaders });

  // 1. Authenticate
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
  );
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser(authHeader.replace("Bearer ", ""));
  if (authError || !user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    // 2. Validate input
    const body = await req.json();
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return new Response(JSON.stringify({ error: "Invalid request." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 3. Your logic here — always scope queries to user.id

    return new Response(JSON.stringify({ success: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    // 4. Generic error — never leak internal details to client
    console.error(
      "[FUNCTION-NAME] Error:",
      error instanceof Error ? error.message : error,
    );
    return new Response(
      JSON.stringify({
        error: "An unexpected error occurred. Please try again.",
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
});
```

---

## Frontend Security Checklist

**Before committing any frontend code:**

- [ ] **No secrets in `src/`** — only `import.meta.env.VITE_*` variables (anon/publishable keys only). Secret keys belong in Supabase Edge Function Secrets, not in Vercel env vars.
- [ ] **No sensitive data in localStorage** — use `sessionStorage` for auth tokens. Non-sensitive UI state (theme, layout prefs) is acceptable in localStorage.
- [ ] **PHI-safe logging** — use `safeLog()` from `src/utils/errorHandler.ts` instead of `console.log/error` for any data that might contain user or health information.
- [ ] **Error boundaries** — all new pages must be wrapped in `<ErrorBoundary>`.
- [ ] **Protected routes** — all authenticated pages must be wrapped in `<ProtectedRoute>`.
- [ ] **Authenticated layout** — all authenticated pages must use `<AuthenticatedLayout>` (not standalone `<AuthenticatedNav>`) to ensure sidebar and bottom nav appear on all devices. **One exception: setup.** See below.

### The one exception to `<AuthenticatedLayout>`: first-run setup

`<FocusedLayout>` (`src/components/FocusedLayout.tsx`) exists for Step 0 and is used by exactly two pages: `/welcome`, and `/onboarding/import` **when reached mid-setup**. It renders the logo, the flow, a theme toggle, and one visible way out — no sidebar, no bottom tabs, no top nav.

**Why the general rule inverts here.** A brand-new account has no expenses, no records, and nothing to substantiate, so the full chrome offers six doors into empty rooms at the moment we are asking for the user's trust and their bank credentials. Worse, the top bar's "Snap a receipt" button is a competing call to action pointing at manual entry, sitting on the one screen whose entire job is to argue for connecting a bank instead.

**Do not "fix" these two pages back onto `<AuthenticatedLayout>`.** It is a deliberate choice, not an oversight.

**Rules for using `<FocusedLayout>`:**

- **Setup only.** Any other authenticated page uses `<AuthenticatedLayout>`. If a second flow ever seems to need it, that is a conversation, not a copy-paste.
- **Always give the user a way out.** Pass `onExit` unless the page body already renders an obvious, always-visible way onward (the import page during its sync is the only current case — there is nothing to escape to yet and it resolves within a minute). Chrome-free must never mean trapped.
- **Exiting completes setup.** Skipping stamps `profiles.onboarding_completed_at` so the flow does not ambush the user again on the next sign-in. Every skipped question is asked again later where it actually blocks something.
- **Security controls are not chrome.** `useSessionTimeout` stays; do not drop it in the name of a bare layout.
- **`/onboarding/import` keeps the full layout for returning users** — someone connecting a second bank from Settings is in an app they already live in. `ImportFrame` in that file picks the frame; leave it conditional.

---

## Database Security Rules

- **RLS required** — every new table must have Row Level Security enabled before first use. Never query without RLS unless using the service role key in a trusted edge function.
- **Policy naming** — `"Users can [action] their own [resource]"` (e.g., `"Users can view their own invoices"`).
- **SECURITY DEFINER functions** — must explicitly set `search_path = public, pg_temp` to prevent schema poisoning.
- **No SELECT \*** — always enumerate columns. This prevents accidental PHI/PFI exposure when new columns are added.
- **Plaid tokens** — stored encrypted with AES-256-GCM in `plaid_connections.encrypted_access_token`. Never store or log plaintext access tokens.

---

## Secrets & Key Management

| Secret                          | Where it lives                 | Notes                                                                                       |
| ------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------- |
| `VITE_SUPABASE_URL`             | Vercel env vars                | Public — safe to expose                                                                     |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Vercel env vars                | Anon key — safe to expose                                                                   |
| `VITE_STRIPE_PUBLISHABLE_KEY`   | Vercel env vars                | Publishable key — safe to expose                                                            |
| `STRIPE_SECRET_KEY`             | Supabase Edge Function Secrets | Never in frontend or Vercel                                                                 |
| `PLAID_CLIENT_ID`               | Supabase Edge Function Secrets | Never in frontend                                                                           |
| `PLAID_SECRET`                  | Supabase Edge Function Secrets | Never in frontend                                                                           |
| `PLAID_ENCRYPTION_KEY`          | Supabase Edge Function Secrets | Base64-encoded 32-byte key; rotate on compromise                                            |
| `GOOGLE_SA_CLIENT_EMAIL`        | Supabase Edge Function Secrets | Vertex AI service-account email (OCR + classifier). BAA-covered                             |
| `GOOGLE_SA_PRIVATE_KEY`         | Supabase Edge Function Secrets | Vertex AI service-account private key (PEM/PKCS#8). Never in frontend; rotate on compromise |
| `GCP_PROJECT`                   | Supabase Edge Function Secrets | GCP project id hosting Vertex AI                                                            |
| `VERTEX_REGION`                 | Supabase Edge Function Secrets | Vertex AI region, e.g. `us-central1`                                                        |
| `SUPABASE_SERVICE_ROLE_KEY`     | Auto-injected by Supabase      | Never commit; never expose to frontend                                                      |

**Rotation schedule:** Rotate all API keys every 90 days. Rotate immediately on suspected compromise.

**If a secret is accidentally committed:**

1. Rotate the key immediately in the provider dashboard
2. Then remove it from git history: `git filter-branch` or BFG Repo Cleaner
3. Force-push the cleaned history
4. Notify wellth.ai.founder@gmail.com

---

## Incident Response

If a security incident is suspected (unauthorized data access, leaked credentials, anomalous API calls):

1. **Identify** — what data class was exposed (PHI/PFI/PII), to whom, and for how long
2. **Contain** — revoke/rotate all affected credentials immediately
3. **Assess** — if PHI was involved, HIPAA breach notification rules may apply (45 CFR §164.400)
4. **Document** — record timeline, actions taken, and resolution
5. **Contact** — wellth.ai.founder@gmail.com

---

## Architecture Rules

### Data Fetching

- Use React Query for ALL data fetching (5-minute stale time default)
- Never use `SELECT *` — always specify columns explicitly
- Avoid N+1 queries — use `.in()` filter for batch fetching
- Pagination limit: 500–1000 items max per query

### Component Structure

- Components live in `src/components/{domain}/` (bills, dashboard, hsa, etc.)
- Pages live in `src/pages/`
- Use existing shadcn/ui components from `src/components/ui/`
- New pages MUST be wrapped in `<ErrorBoundary>` and `<AuthenticatedLayout>` (if authenticated)

---

## Regulatory Limits (IRS)

All IRS dollar limits (HSA contributions, HDHP thresholds, FSA limits) are centralized in **`src/lib/regulatoryLimits.ts`**.

**Rule: Never hardcode IRS limit values elsewhere in the codebase.** Always import from `regulatoryLimits.ts`.

```typescript
import {
  HSA_LIMITS_2025,
  FSA_LIMITS_2025,
  CURRENT_TAX_YEAR,
} from "@/lib/regulatoryLimits";
```

### Current 2025 IRS Limits (tax year 2025)

| Limit                      | Self-only | Family  |
| -------------------------- | --------- | ------- |
| HSA contribution           | $4,300    | $8,550  |
| HSA catch-up (age 55+)     | +$1,000   | +$1,000 |
| HDHP min deductible        | $1,650    | $3,300  |
| HDHP max out-of-pocket     | $8,300    | $16,600 |
| FSA contribution           | $3,300    | —       |
| FSA carryover (if allowed) | $660      | —       |

### 2025 Regulatory Rulings (from IRS Publication 969)

- **Telehealth disregarded coverage** (P.L. 119-21): Plans may cover telehealth/remote care with no deductible without losing HDHP status. Telehealth coverage no longer disqualifies HSA eligibility for plan years beginning after 2024.
- **OTC contraceptives** (Notice 2024-75): Over-the-counter oral and emergency contraceptives are preventive care — no prescription required for HSA eligibility.
- **Male condoms** (Notice 2024-75 / Notice 2024-71): Qualify as both preventive care and §213(d) qualified medical expenses.
- **CGMs for diabetics** (Notice 2024-75): Continuous glucose monitors for diagnosed diabetics are preventive care — HDHP may cover before deductible.

### Annual Update Checklist (every January)

When the IRS publishes new limits (typically November/December):

1. Update `src/lib/regulatoryLimits.ts` — add a new year constant object and update the `_CURRENT` aliases
2. Update `CURRENT_TAX_YEAR` in the same file
3. **Add the new medical mileage period to `MEDICAL_MILEAGE_RATES`** in the same file, and set `confirmed: true` on the prior year's provisional entry once verified against the IRS notice. Mileage entry shows a "provisional rate" warning for any unconfirmed period, and refuses to price a date with no period at all — so a missed January leaves users unable to log driving.
4. Watch for **mid-year** rate changes (2022 had one). `MEDICAL_MILEAGE_RATES` is a list of date ranges precisely so a mid-year notice can be added as a new period rather than overwriting the year.
5. Review `supabase/functions/wellbie-chat/index.ts` system prompt for stale limit references
6. Run `npm run build` to confirm no TypeScript errors

---

## Code Patterns

### Forms

```typescript
// Always use React Hook Form + Zod
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

const schema = z.object({...});
const form = useForm({ resolver: zodResolver(schema) });
```

### Data Fetching

```typescript
// Always use React Query hooks
import { useQuery } from "@tanstack/react-query";

const { data, isLoading } = useQuery({
  queryKey: ["resource", id],
  queryFn: () => supabase.from("table").select("col1, col2").eq("id", id),
  staleTime: 5 * 60 * 1000, // 5 minutes
});
```

### Error Handling

```typescript
// Frontend: use safeLog for anything that might contain user/health data
import { safeLog } from "@/utils/errorHandler";
safeLog('Operation failed', error); // PHI-safe, dev-only logging

// Edge functions: generic client message, detailed server log
} catch (error) {
  console.error("[FUNCTION] Error:", error instanceof Error ? error.message : error);
  return new Response(JSON.stringify({ error: "An unexpected error occurred. Please try again." }), {
    status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
```

---

## File Locations

| Purpose              | Location                                       |
| -------------------- | ---------------------------------------------- |
| Edge Functions       | `supabase/functions/{function-name}/index.ts`  |
| Migrations           | `supabase/migrations/YYYYMMDD_description.sql` |
| Auto-generated Types | `src/integrations/supabase/types.ts`           |
| React Components     | `src/components/{domain}/`                     |
| Pages                | `src/pages/`                                   |
| Custom Hooks         | `src/hooks/`                                   |
| Contexts             | `src/contexts/`                                |
| UI Components        | `src/components/ui/` (shadcn)                  |
| PHI Error Handler    | `src/utils/errorHandler.ts`                    |
| Plaid Encryption     | `supabase/functions/_shared/encryption.ts`     |

---

## Testing & Verification

Before committing any changes:

1. `npm run build` — must pass with zero errors
2. Check TypeScript errors in modified files
3. Verify no PHI in error messages or console output
4. Test in browser — especially for UI changes
5. For Stripe changes: test with `stripe listen --forward-to localhost:54321/functions/v1/`
6. For Plaid changes: use sandbox environment (`PLAID_ENV=sandbox`)
7. For new edge functions: verify OPTIONS → 200, unauthenticated POST → 401, valid POST → expected response

### Continuous integration (`.github/workflows/`)

| Workflow                | Fires on                                         | Does                                                                                                   |
| ----------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `deploy-functions.yml`  | push to `main` touching `supabase/functions/**`  | Deploys changed functions (all of them if `_shared/**` changed), then probes each one unauthenticated  |
| `verify-migrations.yml` | PRs and pushes touching `supabase/migrations/**` | Replays every migration from an empty schema; checks writes to Supabase-managed schemas are idempotent |

**Required repository secrets:** `SUPABASE_ACCESS_TOKEN` (Supabase → Account → Access Tokens) and `SUPABASE_PROJECT_ID` (`fzmdfhdfvayaalhogskm`). Without both, the deploy job fails immediately with a message saying so rather than half-deploying.

**The `--no-verify-jwt` flag is derived, never typed.** It comes from the `SECURITY-EXEMPTION(user-jwt)` marker in the function's own source — and CI re-checks, exactly as the Stop hook does, that the named control is really called before it will open the gateway. Deploying by hand on 2026-08-26, one person got that flag wrong on five functions in a single minute; deriving it means the deploy flag and the declared security model cannot drift apart.

**Migrations are not applied automatically.** CI proves they _can_ run; a human still runs `supabase db push` or `db reset --linked`. Auto-applying schema changes to production on merge is not a mistake this project can afford, and there is no undo.

### The done-checks hook (automated — steps 1, 2 and part of the security policy)

`.claude/hooks/done-checks.mjs` runs as a Claude Code **Stop** hook: at the end of any turn that wrote a file, it checks **only the files that turn touched** and refuses to let the turn end if they fail. `.claude/hooks/on-file-change.mjs` (PostToolUse) formats each written file with prettier and records its path for the Stop hook to read.

| Check                                                                                                   | Applies to                                                 | Blocking?                        |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------- |
| `tsc --noEmit -p tsconfig.app.json`                                                                     | any changed `src/**/*.{ts,tsx}`                            | yes                              |
| `eslint` on the changed files only                                                                      | any changed `src/**/*.{ts,tsx}`                            | yes, on errors                   |
| Credential scan (private keys, Stripe/Supabase/Plaid tokens, pasted JWTs, secret assigned to a literal) | every changed file, plus `.claude/settings.json` every run | yes                              |
| `CREATE TABLE` without `ENABLE ROW LEVEL SECURITY`; `SECURITY DEFINER` without `SET search_path`        | changed `supabase/migrations/*.sql`                        | yes                              |
| `SELECT *`; migration filename format; "run a db reset" reminder                                        | changed `supabase/migrations/*.sql`                        | advisory                         |
| Wildcard CORS, missing `getCorsHeaders`, missing `auth.getUser()`                                       | changed `supabase/functions/*/index.ts`                    | yes                              |
| `import.meta.env.X` where X is neither `VITE_*` nor a Vite builtin                                      | changed `src/**`                                           | yes                              |
| `MEDICAL_MILEAGE_RATES` gaps, overlaps, unconfirmed periods, no coverage for the current year           | changed `regulatoryLimits.ts`                              | gaps/overlaps yes, rest advisory |

**Scoped to changed files on purpose.** The repo carries ~140 pre-existing lint problems; a whole-repo gate would fail on every turn and get switched off within a day.

**It does not run `vite build` or `supabase db reset`** — the first adds a minute to prove what `tsc` already proved, the second means 89 migrations against Docker. When migrations change, the hook says to run `npx supabase db reset --no-seed` and leaves that call to a human.

**It cannot trap a session.** The same failing batch blocks at most twice, then reports and lets the turn end — with an explicit instruction that the failures still have to be surfaced to the user rather than passed over. To silence it: `RECLAIM_SKIP_DONE_CHECKS=1`, or create `.claude/.done-checks-off` (gitignored).

---

## Subscription Tiers

| Tier    | Key Features                           |
| ------- | -------------------------------------- |
| Free    | Basic tracking, receipt scanning       |
| Plus    | AI bill review, unlimited HSA accounts |
| Premium | Priority support, custom reports, API  |

**Prices live only in `src/lib/pricing.ts`.** Never type a plan price anywhere else -- not in a component, not in docs. The amount charged is the Stripe Price id in `create-checkout`'s `TIER_PRICES`; a price change touches both files and the Stripe dashboard. (Until 2026-12 the docs said $9.99/$19.99 while the app showed $19/$49, and the pricing page advertised an annual discount that checkout could not sell.)

Check subscription with `useSubscription()` hook from `src/contexts/SubscriptionContext.tsx`.

---

## AI Integration (Gemini via Vertex AI — BAA-covered)

- Model: `gemini-2.5-flash` via **Vertex AI** (`{region}-aiplatform.googleapis.com`)
- Used for: Receipt OCR (`process-receipt-ocr`) and the Pub 502 expense classifier (`classify-expense` / `_shared/expenseClassifier.ts`). Wellbie chat is deferred to v1.1 (and hidden behind `FF.WELLBIE_ENABLED`) — its own Vertex migration is deferred with it.
- Always redact PHI before sending to AI — use `sanitizePHI()` from `src/utils/errorHandler.ts`
- **Auth:** service-account OAuth2 token minted in `_shared/vertexAuth.ts` from `GOOGLE_SA_CLIENT_EMAIL` / `GOOGLE_SA_PRIVATE_KEY` (+ `GCP_PROJECT` / `VERTEX_REGION`). No API key — the direct AI Studio endpoint is _not_ BAA-eligible, so receipt images and medical expense context must never hit `generativelanguage.googleapis.com`.
- **Setup (out-of-repo):** sign the Google Cloud BAA, enable the Vertex AI API, create a service account with `roles/aiplatform.user`, and load the four secrets above into Supabase Edge Function Secrets.

---

## Lessons Learned

### 2026-03-24

**Issue:** `manualChunks` in `vite.config.ts` created a circular dependency between `react-vendor` and `ui-vendor` chunks, causing `React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED` to be undefined at runtime → blank page in production.
**Fix:** Remove `manualChunks` entirely. Let Vite's default chunking algorithm handle splitting — it avoids circular dependencies automatically.

### 2026-03-24

**Issue:** PWA service worker cached old broken bundle. After deploying a fix, users (including incognito after OAuth redirect) still got the old crash because the old SW served cached assets.
**Fix:** After any bundle-breaking deploy, instruct users to: DevTools → Application → Service Workers → Unregister → hard refresh. For prevention, consider adding `skipWaiting: true` to workbox config so new SW activates immediately.

### 2026-03-24

**Issue:** `react-router-dom` was upgraded from v6 to v7 during a security audit. v7 has breaking changes with the `<BrowserRouter>/<Routes>/<Route>` JSX API, causing a blank page.
**Fix:** Stay on `react-router-dom@^6.x`. Do not upgrade to v7 without a full migration of `App.tsx` routing patterns.

### 2026-03-24

**Issue:** All edge functions had `CORS: Deno.env.get('ALLOWED_ORIGIN') || 'https://wellth.ai'` — a static string fallback. The live site is `https://www.wellth-ai.app` (different origin), causing CORS failures on all edge function calls.
**Fix:** Use `getCorsHeaders(req.headers.get('origin'))` with a whitelist array containing both `https://wellth-ai.app` and `https://www.wellth-ai.app`. See the canonical edge function template above.

### 2026-04-24

**Issue:** The Plaid token-encryption migration (`20251202201215_encrypt_plaid_tokens.sql`) added `encrypted_access_token` but deferred dropping the legacy `access_token NOT NULL` column to a follow-up migration that was never written. First Plaid Link attempt in a fresh sandbox failed with `null value in column "access_token" violates not-null constraint`.
**Fix:** Wrote `20260424120000_drop_legacy_plaid_access_token.sql` to drop the legacy column and set `encrypted_access_token NOT NULL`. **Rule:** never split mandatory schema cleanup into "MANUAL STEPS REQUIRED" comments inside a migration. Either include the cleanup in the same migration (when no data needs back-filling) or write the follow-up migration immediately and commit both together. Comment-driven manual steps get forgotten.

### 2026-05-03

**Issue:** Fresh `npx supabase start` failed in two places, blocking new-contributor onboarding and any CI bootstrap. (a) `20241209000000_add_analytics_and_insurance.sql` `ALTER`s `public.profiles` (and adds `is_admin`) before that table is created in `20251005153724_*`. (b) `20251110220722_99e2f0fc-...sql` creates `provider_reviews` with a SELECT policy referencing `public.can_view_provider_review` and a trigger calling `public.update_provider_review_aggregates` — neither function was ever defined in any migration. Production survived because both pre-dated the move to version-controlled migrations.
**Fix:** Guarded the two ALTERs in `20241209000000` with `DO $$ IF EXISTS (profiles)` blocks; added catch-up migration `20251005154000_catchup_insurance_plan_on_profiles.sql` that runs after profiles is created (idempotent via `ADD COLUMN IF NOT EXISTS`). Added `20251110220721_add_provider_review_function_stubs.sql` defining safe defaults for `can_view_provider_review` and a no-op stub for `update_provider_review_aggregates`, both via `CREATE OR REPLACE` so production behavior is preserved. **Rule:** every migration must be runnable from an empty schema. If a migration depends on tables/functions added in a later migration date-prefix, it has an ordering bug — fix the order or guard with `DO $$` blocks plus a follow-up catch-up migration. Add a CI step that runs `npx supabase db reset` on a clean container to catch regressions.

### 2026-08-31

**Issue:** `supabase db push` refused to apply _any_ migration — including a new one needed to ship a feature — failing with `Remote migration versions not found in local migrations directory: 20260109 20260125 20260412 20260424`. Nothing was actually wrong with the database. Those four files carried an 8-digit version prefix (`20260109_add_wellbie_attachments.sql`) _and_ had a 14-digit sibling on the same date (`20260109010000_extend_receipt_ocr_for_metadata.sql`). The CLI pairs local files against the remote history table with a merge join over sorted versions; an 8-digit version that is a string prefix of a 14-digit version on the same date sorts inconsistently between the two sides, so the join drops both and each appears unmatched. `--include-all` does not help — the check runs first. Fourteen other 8-digit files matched fine, because none of them shares a date with a 14-digit file.
**Fix:** Renamed only those four to a 14-digit prefix ending `000000`, which preserves their existing position (they already sorted first on their day) and leaves file contents untouched; verified no cross-dependency with the same-day siblings. Then repaired the remote history in this order — `migration repair --status applied` for the four new versions **first**, `--status reverted` for the four old versions **second**. That order matters: reverting first would leave a window in which `db push` believes four applied migrations are pending and tries to re-run them, and two of the four (`CREATE POLICY`, `ALTER TABLE ... ADD COLUMN` without `IF NOT EXISTS`) would fail partway through.
**Rule:** **every migration filename must use the full 14-digit `YYYYMMDDHHMMSS` prefix.** An 8-digit prefix is a latent landmine that detonates the day someone adds a second migration on that date — and it detonates as a total deploy block, not as a localized error. Do not rename the fourteen remaining 8-digit files: they currently match the remote history, and renaming them would make `db push` try to re-run them against production.

### 2026-09-14

**Issue:** The offline cache was removed. `vite-plugin-pwa` precached the entire app shell and put a
`NetworkFirst` cache in front of Supabase. On a product where every screen needs a live session and
live bank data, that bought nothing a user could actually use offline, and it caused the 2026-03-24
blank-page incident above — a cached shell kept serving the previous bundle after a deploy, and the
only remedy was talking users through unregistering a service worker by hand.
**Fix:** Removed the plugin. The web app manifest is now a plain static file
(`public/manifest.webmanifest`) linked from `index.html`; the app stays installable to the home
screen because Chrome dropped the service-worker requirement for installability in 108 (mobile) /
112 (desktop). Copy claiming "Works offline" (and "Push Notifications", which was never implemented
at all) was removed from `PWAInstallPrompt.tsx`, `Install.tsx` and `Settings.tsx`.
**Rule:** **`public/sw.js` must keep existing and must keep its URL.** A browser only replaces a
registered service worker by re-fetching the _same_ script URL and finding different bytes. Deleting
the file does not uninstall anything — `/sw.js` would fall through to the SPA rewrite in
`vercel.json`, which answers with `index.html` as `text/html`, the update fails, and the old caching
worker keeps serving a stale bundle on that device **forever**. So `public/sw.js` is now a kill
switch: it claims control, deletes every cache, unregisters itself, and reloads open tabs.
`src/main.tsx` does the same from the page side as a second path. Do not reintroduce a service worker
without a deliberate decision, and never remove the kill switch to "clean up".

### 2026-09-19

**Issue:** Every IRS limit the app displayed was a year stale for all of 2026. `regulatoryLimits.ts` already held the 2026 figures, but labelled "preview, informational only", while the `*_CURRENT` aliases and `CURRENT_TAX_YEAR` still pointed at 2025 -- and the aliases are what the Guide and the investment tracker actually read. One consumer (`HSAInvestmentTracker`) bypassed the alias and imported `HSA_LIMITS_2025` directly, and the Guide hardcoded a "$4,300 grows to ~$8,500" worked example. Adding the new year's numbers and _not moving the aliases_ looks like completing the January checklist while changing nothing a user sees.
**Fix:** Moved the aliases and `CURRENT_TAX_YEAR` to 2026, added the missing `FSA_LIMITS_2026` ($3,400 / $680 carryover, Rev. Proc. 2025-32), pointed the tracker at the alias, and made the Guide's example compute from it. **Rule:** the January update is not done until the aliases move; consumers import `*_CURRENT`, never a pinned year, and no page quotes an IRS figure as a literal.

---

_Last updated: 2026-09-19_
