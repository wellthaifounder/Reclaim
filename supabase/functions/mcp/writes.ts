// Reclaim MCP — expenses and claims: the read tools that describe them and the
// write tools that change them.
//
// Founder decision 2026-12-09: a change made through these tools counts as the
// account holder's own. They are only offered when the user has turned on
// "Let Claude make changes" in Settings (profiles.assistant_writes_enabled),
// and every database function re-checks that switch, so the edge function
// advertising a tool is never what authorizes it.
//
// Every write goes through a SECURITY DEFINER function in
// 20261209180000_mcp_expense_and_claim_writes.sql that scopes to auth.uid()
// and reuses the app's own guards (claim lock, HSA-card refusal, eligibility
// gates). Nothing here writes a table directly except the receipt upload,
// which runs under the caller's RLS.
//
// Data handling: patient NAMES never leave Reclaim (Claude.ai has no BAA).
// Family members are identified by id and relationship only.

import { assertUuid, type Db, ToolInputError } from "./tools.ts";

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value: string, field: string): void {
  if (!DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new ToolInputError(`${field} must be a date in YYYY-MM-DD form.`);
  }
}

// ── Database errors → messages Claude can act on ────────────────────────────

/**
 * The write functions raise "CODE: human message". Codes from those functions
 * and from the app's own guards are input errors the assistant can fix, so
 * their message goes back verbatim. Anything else stays generic.
 */
const USER_FACING =
  /^(MCP_[A-Z_]+|WRITES_DISABLED|SEND_[A-Z_]+|CLAIM_[A-Z_]+|RECORD_[A-Z_]+):\s*(.+)$/s;

export function toToolError(err: unknown): unknown {
  if (!err || typeof err !== "object") return err;
  const e = err as { message?: string; code?: string; details?: string };
  const m = USER_FACING.exec(e.message ?? "");
  if (m) {
    const msg = m[2].trim();
    return new ToolInputError(
      m[1] === "WRITES_DISABLED"
        ? "Changes from Claude are turned off. The user can turn them on in Reclaim → Settings → Claude connector."
        : msg.charAt(0).toUpperCase() + msg.slice(1) + ".",
    );
  }
  if (e.code === "23505" && /one_live_claim/.test(e.message ?? "")) {
    return new ToolInputError(
      "One of these expenses is already in another claim that was sent. Nothing was changed.",
    );
  }
  if (
    e.code === "23514" &&
    /exceeds the transaction amount/.test(e.message ?? "")
  ) {
    return new ToolInputError(
      "Those expenses add up to more than the bank charge they came from.",
    );
  }
  return err;
}

async function call<T>(db: Db, fn: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw toToolError(error);
  return data as T;
}

/** RETURNS TABLE functions come back as an array of one row. */
function one(data: unknown): Row {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error("empty result");
  return row as Row;
}

// ── Switch ──────────────────────────────────────────────────────────────────

export async function writesEnabled(db: Db, userId: string): Promise<boolean> {
  const { data, error } = await db
    .from("profiles")
    .select("assistant_writes_enabled")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data?.assistant_writes_enabled);
}

// ── Family members ──────────────────────────────────────────────────────────

const FAMILY_COLUMNS =
  "id, relationship, qualifies_for_hsa, is_active, created_at";

const RELATIONSHIP_LABEL: Record<string, string> = {
  self: "You",
  spouse: "Spouse",
  child: "Child",
  other_dependent: "Other dependant",
};

export async function listFamilyMembers(db: Db, userId: string) {
  const { data, error } = await db
    .from("family_members")
    .select(FAMILY_COLUMNS)
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .limit(50);
  if (error) throw error;
  const counts: Record<string, number> = {};
  const members: {
    id: string;
    relationship: string;
    label: string;
    counts_for_hsa: boolean | null;
    active: boolean;
  }[] = (data ?? []).map((f: Row) => {
    counts[f.relationship] = (counts[f.relationship] ?? 0) + 1;
    const base = RELATIONSHIP_LABEL[f.relationship] ?? "Family member";
    const numbered =
      f.relationship === "child" || f.relationship === "other_dependent";
    return {
      id: f.id as string,
      relationship: f.relationship as string,
      // Names are never returned. A stable ordinal lets the user say "my
      // second child" and Claude pick the right id.
      label: numbered ? `${base} ${counts[f.relationship]}` : base,
      counts_for_hsa: f.qualifies_for_hsa as boolean | null,
      active: Boolean(f.is_active),
    };
  });
  return {
    family_members: members,
    note: "Names are not shared with Claude. Ask the user which person an expense was for, and pass that member's id as patient_id.",
  };
}

/** Accepts a family member id, or 'self' / 'spouse' when there is exactly one. */
export async function resolvePatient(
  db: Db,
  userId: string,
  patient: string | undefined,
): Promise<string | null> {
  if (!patient) return null;
  const p = patient.trim().toLowerCase();
  if (p === "self" || p === "me" || p === "spouse") {
    const rel = p === "spouse" ? "spouse" : "self";
    const { data, error } = await db
      .from("family_members")
      .select("id")
      .eq("user_id", userId)
      .eq("relationship", rel)
      .limit(2);
    if (error) throw error;
    if (!data || data.length === 0) {
      throw new ToolInputError(
        `No '${rel}' on this account's family list. The user can add one in Reclaim → Settings → Family.`,
      );
    }
    return data[0].id as string;
  }
  assertUuid(patient, "patient_id");
  return patient;
}

// ── list_expenses ───────────────────────────────────────────────────────────

export const EXPENSE_STATUSES = [
  "undecided",
  "eligible",
  "needs_receipt",
  "ineligible",
  "claimed",
  "reimbursed",
] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];

// lifecycle_status is computed by the database from the separate facets;
// these are the user's words for it.
const LIFECYCLE_FOR: Record<ExpenseStatus, string[]> = {
  undecided: ["captured", "pending_review"],
  eligible: ["eligible"],
  needs_receipt: ["needs_receipt"],
  ineligible: ["ineligible"],
  claimed: ["submitted"],
  reimbursed: ["reimbursed"],
};

function statusOf(lifecycle: string | null, claimState: string | null): string {
  if (claimState === "not_reimbursable") return "paid_with_hsa";
  switch (lifecycle) {
    case "eligible":
      return "eligible";
    case "needs_receipt":
      return "needs_receipt";
    case "ineligible":
      return "ineligible";
    case "submitted":
      return "claimed";
    case "reimbursed":
      return "reimbursed";
    default:
      return "undecided";
  }
}

const EXPENSE_LIST_COLUMNS = [
  "id",
  "title",
  "vendor",
  "category",
  "amount",
  "amount_paid",
  "reimbursable_amount",
  "reimbursed_amount",
  "service_date",
  "date",
  "patient_id",
  "eligibility_state",
  "documentation_state",
  "claim_state",
  "lifecycle_status",
  "submitted_record_id",
  "source",
  "source_transaction_id",
  "external_ref",
  "confirmed_at",
  "notes",
].join(", ");

export interface ListExpensesInput {
  start_date: string;
  end_date: string;
  status?: ExpenseStatus;
  limit?: number;
  offset?: number;
}

export async function listExpenses(
  db: Db,
  userId: string,
  input: ListExpensesInput,
) {
  assertDate(input.start_date, "start_date");
  assertDate(input.end_date, "end_date");
  if (input.end_date < input.start_date) {
    throw new ToolInputError("end_date is before start_date.");
  }
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), 500);
  const offset = Math.max(Math.trunc(input.offset ?? 0), 0);

  let q = db
    .from("invoices")
    .select(EXPENSE_LIST_COLUMNS)
    .eq("user_id", userId)
    .gte("service_date", input.start_date)
    .lte("service_date", input.end_date);
  if (input.status) q = q.in("lifecycle_status", LIFECYCLE_FOR[input.status]);

  const [{ data, error }, family, claims] = await Promise.all([
    q
      .order("service_date", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + limit),
    listFamilyMembers(db, userId),
    db
      .from("substantiation_records")
      .select("id, record_number")
      .eq("user_id", userId)
      .limit(2000),
  ]);
  if (error) throw error;
  if (claims.error) throw claims.error;

  const labels = new Map(
    family.family_members.map((f: { id: string; label: string }) => [
      f.id,
      f.label,
    ]),
  );
  const numbers = new Map<string, string>(
    (claims.data ?? []).map((c: Row) => [c.id, c.record_number]),
  );
  const rows: Row[] = data ?? [];
  const page = rows.slice(0, limit);

  const expenses = page.map((e) => {
    const full = Number(e.reimbursable_amount ?? e.amount_paid ?? e.amount);
    return {
      id: e.id as string,
      service_date: (e.service_date ?? e.date ?? null) as string | null,
      provider: (e.vendor ?? null) as string | null,
      name: (e.title ?? null) as string | null,
      category: (e.category ?? null) as string | null,
      amount: Number(e.amount),
      left_to_claim: Math.max(
        Math.round((full - Number(e.reimbursed_amount ?? 0)) * 100) / 100,
        0,
      ),
      status: statusOf(e.lifecycle_status, e.claim_state),
      eligibility: e.eligibility_state as string,
      documentation: e.documentation_state as string,
      patient: e.patient_id
        ? {
            id: e.patient_id as string,
            label: labels.get(e.patient_id) ?? null,
          }
        : null,
      claim: e.submitted_record_id
        ? {
            id: e.submitted_record_id as string,
            number: numbers.get(e.submitted_record_id) ?? null,
          }
        : null,
      transaction_id: (e.source_transaction_id ?? null) as string | null,
      added_by: (e.source ?? null) as string | null,
      external_ref: (e.external_ref ?? null) as string | null,
      confirmed_at: (e.confirmed_at ?? null) as string | null,
      notes: (e.notes ?? null) as string | null,
    };
  });

  return {
    expenses,
    next_offset: rows.length > limit ? offset + limit : null,
  };
}

// ── list_claims ─────────────────────────────────────────────────────────────

const CLAIM_COLUMNS = [
  "id",
  "record_number",
  "tax_year",
  "status",
  "purpose",
  "total_amount",
  "expense_count",
  "custodian",
  "generated_at",
  "sent_at",
  "reimbursed_at",
  "reimbursed_transaction_id",
  "source",
  "external_ref",
].join(", ");

const CLAIM_STATUS_WORD: Record<string, string> = {
  generated: "draft",
  sent: "sent",
  reimbursed: "paid",
  voided: "voided",
};

export async function listClaims(
  db: Db,
  userId: string,
  input: { status?: "draft" | "sent" | "paid" | "voided" },
) {
  let q = db
    .from("substantiation_records")
    .select(CLAIM_COLUMNS)
    .eq("user_id", userId)
    .eq("purpose", "claim");
  if (input.status) {
    const dbStatus = Object.entries(CLAIM_STATUS_WORD).find(
      ([, w]) => w === input.status,
    )?.[0];
    q = q.eq("status", dbStatus);
  }
  const { data, error } = await q
    .order("generated_at", { ascending: false })
    .limit(500);
  if (error) throw error;

  const ids = (data ?? []).map((c: Row) => c.id as string);
  const items: Row[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data: batch, error: itemErr } = await db
      .from("substantiation_record_items")
      .select("substantiation_record_id, invoice_id, amount_at_submission")
      .in("substantiation_record_id", ids.slice(i, i + 100))
      .limit(5000);
    if (itemErr) throw itemErr;
    items.push(...(batch ?? []));
  }
  const byClaim = new Map<string, Row[]>();
  for (const it of items) {
    const list = byClaim.get(it.substantiation_record_id) ?? [];
    list.push(it);
    byClaim.set(it.substantiation_record_id, list);
  }

  return {
    claims: (data ?? []).map((c: Row) => ({
      id: c.id as string,
      number: c.record_number as string,
      status: CLAIM_STATUS_WORD[c.status] ?? c.status,
      tax_year: c.tax_year as number,
      total: Number(c.total_amount),
      custodian: (c.custodian ?? null) as string | null,
      created_at: c.generated_at as string,
      sent_at: (c.sent_at ?? null) as string | null,
      paid_at: (c.reimbursed_at ?? null) as string | null,
      deposit_transaction_id: (c.reimbursed_transaction_id ?? null) as
        | string
        | null,
      added_by: (c.source ?? "app") as string,
      external_ref: (c.external_ref ?? null) as string | null,
      expenses: (byClaim.get(c.id) ?? []).map((it) => ({
        expense_id: it.invoice_id as string,
        amount: Number(it.amount_at_submission),
      })),
    })),
  };
}

// ── add_expense ─────────────────────────────────────────────────────────────

export interface AddExpenseInput {
  date: string;
  provider: string;
  amount: number;
  category?: string;
  patient_id?: string;
  notes?: string;
  transaction_id?: string;
  paid_with_hsa?: boolean;
  eligibility?: "eligible" | "ineligible";
  ineligible_reason?: string;
  external_ref?: string;
}

export async function addExpense(
  db: Db,
  userId: string,
  input: AddExpenseInput,
  source: "claude" | "import" = "claude",
) {
  assertDate(input.date, "date");
  if (input.transaction_id) assertUuid(input.transaction_id, "transaction_id");
  const patientId = await resolvePatient(db, userId, input.patient_id);

  const row = one(
    await call(db, "mcp_add_expense", {
      p_service_date: input.date,
      p_provider: input.provider,
      p_amount: input.amount,
      p_category: input.category ?? null,
      p_patient_id: patientId,
      p_notes: input.notes ?? null,
      p_transaction_id: input.transaction_id ?? null,
      p_paid_with_hsa: input.paid_with_hsa ?? null,
      p_external_ref: input.external_ref ?? null,
      p_source: source,
    }),
  );
  const id = row.expense_id as string;
  const created = Boolean(row.created);

  // Only a new expense takes the verdict. Re-running an import must never
  // overwrite a decision made since, and a locked one would refuse anyway.
  // A refused verdict (e.g. care dated before the HSA existed) does not undo
  // the expense: it is real spending either way, and the refusal is reported
  // so the user can see why it stayed undecided.
  let eligibility: string | null = null;
  let eligibility_refused: string | null = null;
  if (created && input.eligibility) {
    try {
      eligibility = await setExpenseStatus(db, {
        id,
        status: input.eligibility,
        reason: input.ineligible_reason,
      });
    } catch (err) {
      if (!(err instanceof ToolInputError)) throw err;
      eligibility_refused = err.message;
    }
  }
  return { id, created, eligibility, eligibility_refused };
}

export async function setExpenseStatus(
  db: Db,
  input: { id: string; status: "eligible" | "ineligible"; reason?: string },
): Promise<string> {
  assertUuid(input.id, "id");
  return await call<string>(db, "mcp_set_expense_eligibility", {
    p_invoice_id: input.id,
    p_status: input.status,
    p_reason: input.reason ?? null,
  });
}

// ── Claims ──────────────────────────────────────────────────────────────────

export async function createClaim(
  db: Db,
  input: {
    expense_ids: string[];
    custodian?: string;
    external_ref?: string;
    created_on?: string;
    confirmed_no_double_benefit: boolean;
  },
  source: "claude" | "import" = "claude",
) {
  if (!Array.isArray(input.expense_ids) || input.expense_ids.length === 0) {
    throw new ToolInputError("expense_ids must list at least one expense.");
  }
  input.expense_ids.forEach((id) => assertUuid(id, "expense_ids"));
  if (input.created_on) assertDate(input.created_on, "created_on");
  const row = one(
    await call(db, "mcp_create_claim", {
      p_invoice_ids: input.expense_ids,
      p_attested: input.confirmed_no_double_benefit === true,
      p_custodian: input.custodian ?? null,
      p_external_ref: input.external_ref ?? null,
      p_generated_at: input.created_on ? `${input.created_on}T12:00:00Z` : null,
      p_source: source,
    }),
  );
  return {
    id: row.record_id as string,
    number: row.record_number as string,
    total: Number(row.total_amount),
    expense_count: Number(row.expense_count),
    created: Boolean(row.created),
    status: "draft",
  };
}

export async function markClaim(
  db: Db,
  input: {
    id: string;
    status: "sent" | "paid";
    date?: string;
    deposit_transaction_id?: string;
  },
) {
  assertUuid(input.id, "id");
  if (input.date) assertDate(input.date, "date");
  const at = input.date ? `${input.date}T12:00:00Z` : null;

  if (input.status === "sent") {
    if (input.deposit_transaction_id) {
      throw new ToolInputError(
        "deposit_transaction_id only applies when marking a claim paid.",
      );
    }
    const row = one(
      await call(db, "mcp_mark_claim_sent", {
        p_record_id: input.id,
        p_sent_at: at,
      }),
    );
    return {
      number: row.record_number as string,
      status: "sent",
      expenses_locked: Number(row.expenses_locked),
    };
  }

  if (input.deposit_transaction_id) {
    assertUuid(input.deposit_transaction_id, "deposit_transaction_id");
  }
  const row = one(
    await call(db, "mcp_mark_claim_paid", {
      p_record_id: input.id,
      p_transaction_id: input.deposit_transaction_id ?? null,
      p_paid_at: at,
    }),
  );
  return {
    number: row.record_number as string,
    status: "paid",
    expenses_closed: Number(row.expenses_closed),
    amount_applied: Number(row.amount_applied),
    deposit_amount:
      row.deposit_amount === null ? null : Number(row.deposit_amount),
    // Deposit minus claim. Custodians sometimes pay a little less (a fee, a
    // disallowed line); the claim still closes, and the gap is shown.
    difference: row.difference === null ? null : Number(row.difference),
  };
}

// ── attach_document ─────────────────────────────────────────────────────────

export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const DOC_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "image/webp": "webp",
};
export const DOCUMENT_KINDS = [
  "receipt",
  "invoice",
  "itemized_statement",
  "eob",
  "payment_receipt",
  "prescription_label",
  "letter_of_medical_necessity",
  "other",
] as const;

export interface StorageDb extends Db {
  storage: {
    from(bucket: string): {
      upload(
        path: string,
        body: Uint8Array,
        opts: { contentType: string; upsert: boolean },
      ): Promise<{ error: unknown }>;
    };
  };
}

export async function attachDocument(
  db: StorageDb,
  userId: string,
  input: {
    expense_id: string;
    file_name: string;
    content_type: string;
    data_base64: string;
    kind?: (typeof DOCUMENT_KINDS)[number];
  },
) {
  assertUuid(input.expense_id, "expense_id");
  const ext = DOC_TYPES[input.content_type];
  if (!ext) {
    throw new ToolInputError(
      "content_type must be a PDF, JPEG, PNG, HEIC or WebP.",
    );
  }
  let bytes: Uint8Array;
  try {
    const bin = atob(input.data_base64.replace(/\s+/g, ""));
    bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    throw new ToolInputError("data_base64 is not valid base64.");
  }
  if (bytes.length === 0 || bytes.length > MAX_DOCUMENT_BYTES) {
    throw new ToolInputError("Documents must be between 1 byte and 8 MB.");
  }

  const { data: inv, error: invErr } = await db
    .from("invoices")
    .select("id")
    .eq("user_id", userId)
    .eq("id", input.expense_id)
    .maybeSingle();
  if (invErr) throw invErr;
  if (!inv) throw new ToolInputError("No expense with that id.");

  // The stored name is generated, never the caller's: file names often carry
  // a patient's name, and the path is the first thing a storage listing shows.
  const safeName = `document.${ext}`;
  const path = `${userId}/${input.expense_id}/${Date.now()}-${safeName}`;
  const { error: upErr } = await db.storage
    .from("receipts")
    .upload(path, bytes, { contentType: input.content_type, upsert: false });
  if (upErr) throw upErr;

  const kind = input.kind ?? "receipt";
  const { error: recErr } = await db.from("receipts").insert({
    invoice_id: input.expense_id,
    user_id: userId,
    file_path: path,
    file_name: input.file_name.slice(0, 200),
    file_type: input.content_type,
    document_type: kind,
    document_type_source: "person",
  });
  if (recErr) throw recErr;
  return { attached: true, expense_id: input.expense_id, kind };
}
