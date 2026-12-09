// Reclaim MCP — tool implementations.
//
// Every function here takes a Supabase client that was created with the
// caller's own access token, so RLS already limits it to the caller's rows.
// Each query ALSO filters on user_id explicitly. That is deliberate defence in
// depth: a future migration that loosens a policy (or a service-role client
// passed here by mistake) must still not leak another user's data.
//
// Data-handling rules for anything returned to the assistant:
//   - Never select plaid_connections.encrypted_access_token or item_id.
//   - Accounts are identified by name, type and the last-4 `mask` only.
//   - Receipt detail is limited to document type, provider name, service
//     date and line-item descriptions. Patient names, raw OCR output,
//     insurance details, file paths and file names are never returned.
//
// No `SELECT *` anywhere: columns are enumerated so a column added later can
// never reach the assistant by accident.

import { type MccInfo, tierCandidate } from "./hsaCandidates.ts";

// Narrow structural type so tests can pass an in-memory fake. The real value
// is a supabase-js client.
// deno-lint-ignore no-explicit-any
export type Db = {
  from(table: string): any;
  rpc(fn: string, args: unknown): any;
};

export class ToolInputError extends Error {}

// ── Column lists ────────────────────────────────────────────────────────────

export const TXN_LIST_COLUMNS = [
  "id",
  "transaction_date",
  "amount",
  "signed_amount",
  "vendor",
  "description",
  "category",
  "pfc_primary",
  "pfc_detailed",
  "merchant_category_code",
  "plaid_account_id",
  "is_pending",
  "is_medical",
  "needs_review",
  "is_transfer",
  "classification_reason",
  "assistant_suggestion",
  "invoice_id",
].join(", ");

const TXN_DETAIL_COLUMNS = [
  TXN_LIST_COLUMNS,
  "notes",
  "source",
  "is_split",
  "split_parent_id",
  "classification_explanation",
  "assistant_suggestion_note",
  "assistant_suggested_at",
].join(", ");

export const ACCOUNT_COLUMNS =
  "id, connection_id, name, official_name, mask, type, subtype, is_hsa, is_active";

export const CONNECTION_COLUMNS = "id, institution_name";

const EXPENSE_COLUMNS =
  "id, title, vendor, category, amount, service_date, eligibility_state, documentation_state, claim_state, lifecycle_status";

const RECEIPT_COLUMNS = "id, document_type, uploaded_at";

const OCR_COLUMNS =
  "receipt_id, scan_status, extracted_vendor, extracted_document_type, extracted_service_date, extracted_amount, extracted_items, metadata_full";

// ── Input helpers ───────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_RANGE_DAYS = 366 * 5;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
/** search_hsa_candidates scans at most this many transactions. */
export const CANDIDATE_SCAN_LIMIT = 5000;
const SCAN_BATCH = 1000;

function assertDate(value: string, field: string): void {
  if (!DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new ToolInputError(`${field} must be a date in YYYY-MM-DD form.`);
  }
}

export function assertUuid(value: string, field: string): void {
  if (!UUID_RE.test(value)) {
    throw new ToolInputError(`${field} is not a valid id.`);
  }
}

function assertRange(start: string, end: string): void {
  assertDate(start, "start_date");
  assertDate(end, "end_date");
  const days =
    (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) /
    86_400_000;
  if (days < 0) throw new ToolInputError("end_date is before start_date.");
  if (days > MAX_RANGE_DAYS) {
    throw new ToolInputError("Date range is limited to 5 years per call.");
  }
}

// Plaid personal_finance_category primaries. A category filter naming one of
// these matches pfc_primary; any other UPPER_SNAKE value matches pfc_detailed;
// anything else matches the legacy free-text `category` column.
const PFC_PRIMARIES = new Set([
  "INCOME",
  "TRANSFER_IN",
  "TRANSFER_OUT",
  "LOAN_PAYMENTS",
  "BANK_FEES",
  "ENTERTAINMENT",
  "FOOD_AND_DRINK",
  "GENERAL_MERCHANDISE",
  "HOME_IMPROVEMENT",
  "MEDICAL",
  "PERSONAL_CARE",
  "GENERAL_SERVICES",
  "GOVERNMENT_AND_NON_PROFIT",
  "TRANSPORTATION",
  "TRAVEL",
  "RENT_AND_UTILITIES",
  "OTHER",
]);

/** ILIKE pattern for a merchant search; wildcard characters are stripped. */
export function merchantPattern(merchant: string): string {
  const cleaned = merchant.replace(/[%_\\*,()"]/g, " ").trim();
  if (cleaned.length === 0) {
    throw new ToolInputError("merchant must contain letters or numbers.");
  }
  return `%${cleaned}%`;
}

// ── Cursor ──────────────────────────────────────────────────────────────────
// Keyset over (transaction_date DESC, id DESC). Opaque to the client.

interface Cursor {
  d: string;
  i: string;
}

function toBase64Url(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): string {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/");
  return atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

export function encodeCursor(c: Cursor): string {
  return toBase64Url(JSON.stringify(c));
}

export function decodeCursor(raw: string): Cursor {
  try {
    const parsed = JSON.parse(fromBase64Url(raw));
    // Both values are interpolated into a PostgREST filter, so they are
    // validated to exact shapes before use, never passed through.
    if (
      typeof parsed?.d === "string" &&
      DATE_RE.test(parsed.d) &&
      typeof parsed?.i === "string" &&
      UUID_RE.test(parsed.i)
    ) {
      return { d: parsed.d, i: parsed.i };
    }
  } catch {
    // fall through
  }
  throw new ToolInputError("cursor is invalid or expired.");
}

// ── Shaping ─────────────────────────────────────────────────────────────────

interface AccountRow {
  id: string;
  connection_id: string;
  name: string | null;
  official_name: string | null;
  mask: string | null;
  type: string | null;
  subtype: string | null;
  is_hsa: boolean | null;
  is_active: boolean;
}

export interface AccountOut {
  id: string;
  name: string | null;
  institution: string | null;
  type: string | null;
  subtype: string | null;
  mask: string | null;
  is_hsa: boolean;
  is_active: boolean;
}

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

function reviewStatus(t: Row): string {
  if (t.classification_reason === "user") {
    return t.is_medical
      ? "you_confirmed_healthcare"
      : "you_said_not_healthcare";
  }
  if (t.needs_review) return "awaiting_your_review";
  if (t.is_medical) return "healthcare";
  return "not_flagged";
}

function shapeTxn(t: Row, accounts: Map<string, AccountOut>) {
  const acct = t.plaid_account_id ? accounts.get(t.plaid_account_id) : null;
  return {
    id: t.id as string,
    date: t.transaction_date as string,
    amount: Number(t.amount),
    // Plaid convention: positive = money out. Manual entries have no sign.
    direction:
      t.signed_amount === null || t.signed_amount === undefined
        ? "debit"
        : Number(t.signed_amount) < 0
          ? "credit"
          : "debit",
    merchant: (t.vendor ?? t.description ?? null) as string | null,
    description: (t.description ?? null) as string | null,
    category: {
      legacy: (t.category ?? null) as string | null,
      pfc_primary: (t.pfc_primary ?? null) as string | null,
      pfc_detailed: (t.pfc_detailed ?? null) as string | null,
    },
    mcc: (t.merchant_category_code ?? null) as string | null,
    account: acct
      ? {
          id: acct.id,
          name: acct.name,
          institution: acct.institution,
          mask: acct.mask,
        }
      : null,
    pending: Boolean(t.is_pending),
    is_transfer: Boolean(t.is_transfer),
    review_status: reviewStatus(t),
    claude_suggestion: (t.assistant_suggestion ?? null) as string | null,
    has_expense: t.invoice_id !== null && t.invoice_id !== undefined,
  };
}

// ── Accounts ────────────────────────────────────────────────────────────────

async function loadAccounts(db: Db, userId: string): Promise<AccountOut[]> {
  const [accountsRes, connsRes] = await Promise.all([
    db
      .from("plaid_accounts")
      .select(ACCOUNT_COLUMNS)
      .eq("user_id", userId)
      .order("created_at", { ascending: true })
      .limit(500),
    db
      .from("plaid_connections")
      .select(CONNECTION_COLUMNS)
      .eq("user_id", userId)
      .limit(500),
  ]);
  if (accountsRes.error) throw accountsRes.error;
  if (connsRes.error) throw connsRes.error;

  const institutions = new Map<string, string | null>(
    (connsRes.data ?? []).map((c: Row) => [c.id, c.institution_name ?? null]),
  );
  return (accountsRes.data ?? []).map((a: AccountRow) => ({
    id: a.id,
    name: a.name ?? a.official_name ?? null,
    institution: institutions.get(a.connection_id) ?? null,
    type: a.type ?? null,
    subtype: a.subtype ?? null,
    mask: a.mask ?? null,
    is_hsa: Boolean(a.is_hsa),
    is_active: Boolean(a.is_active),
  }));
}

export async function listAccounts(db: Db, userId: string) {
  const accounts = await loadAccounts(db, userId);
  return { accounts };
}

// ── list_transactions ───────────────────────────────────────────────────────

export interface ListTransactionsInput {
  start_date: string;
  end_date: string;
  account_id?: string;
  merchant?: string;
  category?: string;
  min_amount?: number;
  max_amount?: number;
  cursor?: string;
  limit?: number;
}

export async function listTransactions(
  db: Db,
  userId: string,
  input: ListTransactionsInput,
) {
  assertRange(input.start_date, input.end_date);
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? DEFAULT_PAGE_SIZE), 1),
    MAX_PAGE_SIZE,
  );

  // Validate every input before building the query: several values are
  // interpolated into PostgREST filters and must have exact shapes.
  if (input.account_id) assertUuid(input.account_id, "account_id");
  const pattern = input.merchant ? merchantPattern(input.merchant) : null;
  let categoryFilter: { col: string; value: string; ilike: boolean } | null =
    null;
  if (input.category) {
    const c = input.category.trim();
    if (PFC_PRIMARIES.has(c.toUpperCase())) {
      categoryFilter = {
        col: "pfc_primary",
        value: c.toUpperCase(),
        ilike: false,
      };
    } else if (/^[A-Za-z]+(_[A-Za-z]+)+$/.test(c)) {
      categoryFilter = {
        col: "pfc_detailed",
        value: c.toUpperCase(),
        ilike: false,
      };
    } else if (/^[A-Za-z][A-Za-z &-]{0,63}$/.test(c)) {
      categoryFilter = { col: "category", value: c, ilike: true };
    } else {
      throw new ToolInputError("category is not a recognized category name.");
    }
  }
  const cursor = input.cursor ? decodeCursor(input.cursor) : null;

  let q = db
    .from("transactions")
    .select(TXN_LIST_COLUMNS)
    .eq("user_id", userId)
    .gte("transaction_date", input.start_date)
    .lte("transaction_date", input.end_date);

  if (input.account_id) q = q.eq("plaid_account_id", input.account_id);
  if (pattern) q = q.ilike("vendor", pattern);
  if (categoryFilter) {
    q = categoryFilter.ilike
      ? q.ilike(categoryFilter.col, categoryFilter.value)
      : q.eq(categoryFilter.col, categoryFilter.value);
  }
  if (input.min_amount !== undefined) q = q.gte("amount", input.min_amount);
  if (input.max_amount !== undefined) q = q.lte("amount", input.max_amount);
  if (cursor) {
    q = q.or(
      `transaction_date.lt.${cursor.d},and(transaction_date.eq.${cursor.d},id.lt.${cursor.i})`,
    );
  }

  // One extra row tells us whether there is another page.
  const [{ data, error }, accounts] = await Promise.all([
    q
      .order("transaction_date", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1),
    loadAccounts(db, userId),
  ]);
  if (error) throw error;

  const rows: Row[] = data ?? [];
  const page = rows.slice(0, limit);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const last = page[page.length - 1];
  return {
    transactions: page.map((t) => shapeTxn(t, byId)),
    next_cursor:
      rows.length > limit && last
        ? encodeCursor({ d: last.transaction_date, i: last.id })
        : null,
  };
}

// ── get_transaction ─────────────────────────────────────────────────────────

/** OCR line items are stored as a JSON array of short strings. */
function lineItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is string => typeof x === "string")
    .map((s) => s.slice(0, 200))
    .slice(0, 50);
}

/**
 * The receipt's priced lines with eligibility (yes / no / unsure), as the
 * scan read them or as the person corrected them. Lets Claude see a mixed
 * receipt and claim only the eligible share.
 */
function pricedLines(
  raw: unknown,
): { description: string; amount: number | null; eligible: string }[] {
  if (!raw || typeof raw !== "object") return [];
  const items = (raw as { line_items?: unknown }).line_items;
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (x): x is Record<string, unknown> =>
        !!x && typeof x === "object" && typeof x.description === "string",
    )
    .slice(0, 60)
    .map((x) => ({
      description: String(x.description).slice(0, 120),
      amount: typeof x.amount === "number" ? x.amount : null,
      eligible:
        x.eligible === "yes" || x.eligible === "no" ? x.eligible : "unsure",
    }));
}

export async function getTransaction(db: Db, userId: string, id: string) {
  assertUuid(id, "id");

  const { data: txn, error } = await db
    .from("transactions")
    .select(TXN_DETAIL_COLUMNS)
    .eq("user_id", userId)
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!txn) return null;

  const accounts = await loadAccounts(db, userId);
  const base = shapeTxn(txn, new Map(accounts.map((a) => [a.id, a])));

  // Splits: the medical portion of a mixed basket, carved out by the user.
  const { data: splits, error: splitErr } = await db
    .from("transaction_splits")
    .select("id, amount, description")
    .eq("parent_transaction_id", id)
    .limit(100);
  if (splitErr) throw splitErr;

  let expense: Row | null = null;
  let documents: Row[] = [];

  if (txn.invoice_id) {
    const { data: inv, error: invErr } = await db
      .from("invoices")
      .select(EXPENSE_COLUMNS)
      .eq("user_id", userId)
      .eq("id", txn.invoice_id)
      .maybeSingle();
    if (invErr) throw invErr;
    expense = inv ?? null;

    if (expense) {
      const { data: links, error: linkErr } = await db
        .from("receipt_invoices")
        .select("receipt_id")
        .eq("user_id", userId)
        .eq("invoice_id", expense.id)
        .limit(50);
      if (linkErr) throw linkErr;
      const receiptIds = (links ?? []).map((l: Row) => l.receipt_id as string);

      if (receiptIds.length > 0) {
        const [recRes, ocrRes] = await Promise.all([
          db
            .from("receipts")
            .select(RECEIPT_COLUMNS)
            .eq("user_id", userId)
            .in("id", receiptIds),
          db
            .from("receipt_ocr_data")
            .select(OCR_COLUMNS)
            .in("receipt_id", receiptIds),
        ]);
        if (recRes.error) throw recRes.error;
        if (ocrRes.error) throw ocrRes.error;
        const ocrByReceipt = new Map<string, Row>(
          (ocrRes.data ?? []).map((o: Row) => [o.receipt_id, o]),
        );
        documents = (recRes.data ?? []).map((r: Row) => {
          const o = ocrByReceipt.get(r.id);
          return {
            id: r.id,
            document_type:
              r.document_type ?? o?.extracted_document_type ?? null,
            uploaded_at: r.uploaded_at,
            provider: o?.extracted_vendor ?? null,
            service_date: o?.extracted_service_date ?? null,
            amount: o?.extracted_amount ?? null,
            line_items: lineItems(o?.extracted_items),
            priced_lines: pricedLines(o?.metadata_full),
            scan_status: o?.scan_status ?? null,
          };
        });
      }
    }
  }

  return {
    ...base,
    notes: txn.notes ?? null,
    source: txn.source ?? null,
    reclaim_explanation: txn.classification_explanation ?? null,
    claude_suggestion_note: txn.assistant_suggestion_note ?? null,
    splits: (splits ?? []).map((s: Row) => ({
      id: s.id,
      amount: Number(s.amount),
      description: s.description ?? null,
    })),
    expense: expense
      ? {
          id: expense.id,
          name: expense.title ?? expense.vendor ?? null,
          provider: expense.vendor ?? null,
          category: expense.category ?? null,
          amount: Number(expense.amount),
          service_date: expense.service_date ?? null,
          eligibility: expense.eligibility_state ?? null,
          documentation: expense.documentation_state ?? null,
          claim: expense.claim_state ?? null,
          status: expense.lifecycle_status ?? null,
        }
      : null,
    documents,
  };
}

// ── search_hsa_candidates ───────────────────────────────────────────────────

export async function searchHsaCandidates(
  db: Db,
  userId: string,
  input: { start_date: string; end_date: string },
) {
  assertRange(input.start_date, input.end_date);

  const { data: mccRows, error: mccErr } = await db
    .from("mcc_codes")
    .select("code, description, is_medical, is_reviewable_otc")
    .or("is_medical.eq.true,is_reviewable_otc.eq.true")
    .limit(1000);
  if (mccErr) throw mccErr;
  const mcc = new Map<string, MccInfo>(
    (mccRows ?? []).map((m: Row) => [
      m.code,
      {
        description: m.description,
        is_medical: Boolean(m.is_medical),
        is_reviewable_otc: Boolean(m.is_reviewable_otc),
      },
    ]),
  );

  // Page through the range in id-stable batches.
  const rows: Row[] = [];
  let truncated = false;
  for (let offset = 0; ; offset += SCAN_BATCH) {
    const { data, error } = await db
      .from("transactions")
      .select(TXN_LIST_COLUMNS)
      .eq("user_id", userId)
      .gte("transaction_date", input.start_date)
      .lte("transaction_date", input.end_date)
      .eq("is_transfer", false)
      .order("transaction_date", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + SCAN_BATCH - 1);
    if (error) throw error;
    const batch: Row[] = data ?? [];
    rows.push(...batch);
    if (batch.length < SCAN_BATCH) break;
    if (rows.length >= CANDIDATE_SCAN_LIMIT) {
      truncated = true;
      break;
    }
  }

  const accounts = await loadAccounts(db, userId);
  const byId = new Map(accounts.map((a) => [a.id, a]));

  const likely: Row[] = [];
  const maybe: Row[] = [];
  for (const t of rows.slice(0, CANDIDATE_SCAN_LIMIT)) {
    const verdict = tierCandidate(
      {
        vendor: t.vendor ?? null,
        description: t.description ?? null,
        merchant_category_code: t.merchant_category_code ?? null,
        pfc_primary: t.pfc_primary ?? null,
        pfc_detailed: t.pfc_detailed ?? null,
        signed_amount:
          t.signed_amount === null || t.signed_amount === undefined
            ? null
            : Number(t.signed_amount),
        is_medical: t.is_medical ?? null,
        is_transfer: t.is_transfer ?? null,
        classification_reason: t.classification_reason ?? null,
      },
      mcc,
    );
    if (!verdict) continue;
    const item = {
      ...shapeTxn(t, byId),
      tier: verdict.tier,
      reasons: verdict.reasons,
    };
    (verdict.tier === "likely" ? likely : maybe).push(item);
  }

  const sum = (xs: Row[]) =>
    Math.round(xs.reduce((s, x) => s + (x.amount as number), 0) * 100) / 100;

  return {
    summary: {
      scanned: Math.min(rows.length, CANDIDATE_SCAN_LIMIT),
      truncated,
      likely_count: likely.length,
      likely_total: sum(likely),
      maybe_count: maybe.length,
      maybe_total: sum(maybe),
    },
    likely,
    maybe,
    note: "Tiers are search hints, not eligibility decisions. Eligibility depends on what was bought, for whom, and the date of service; a receipt settles it.",
  };
}

// ── suggest_hsa_status (write, gated) ──────────────────────────────────────

export type SuggestOutcome =
  | "suggested"
  | "disabled"
  | "not_found"
  | "already_decided";

export async function suggestHsaStatus(
  db: Db,
  input: { id: string; status: "eligible" | "ineligible"; note?: string },
  clientId: string,
): Promise<SuggestOutcome> {
  assertUuid(input.id, "id");
  if (input.status !== "eligible" && input.status !== "ineligible") {
    throw new ToolInputError("status must be eligible or ineligible.");
  }
  // The RPC re-checks auth.uid(), the user's switch, ownership, and whether
  // the user already decided — none of that is trusted from here.
  const { data, error } = await db.rpc("suggest_hsa_status", {
    p_transaction_id: input.id,
    p_suggestion: input.status,
    p_note: input.note ?? null,
    p_client_id: clientId,
  });
  if (error) throw error;
  return data as SuggestOutcome;
}

export async function suggestionsEnabled(
  db: Db,
  userId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from("profiles")
    .select("assistant_suggestions_enabled")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data?.assistant_suggestions_enabled);
}
