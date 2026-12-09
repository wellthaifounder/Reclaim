// Reclaim MCP — import an HSA ledger kept somewhere else.
//
// One row per expense. Rows that share a claim_ref become one claim, which is
// created, marked sent and marked paid with the dates the ledger gives, so the
// history reads in Reclaim as it actually happened.
//
// Idempotent: every expense and claim is keyed by an external ref (the row's
// `ref`, or a hash of its date, provider and amount), so running the same
// import twice changes nothing the second time, and an import that stopped
// halfway can simply be run again.

import { type Db, ToolInputError } from "./tools.ts";
import {
  addExpense,
  createClaim,
  markClaim,
  resolvePatient,
} from "./writes.ts";

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

export const MAX_IMPORT_ROWS = 200;

export const LEDGER_STATUSES = [
  "undecided",
  "eligible",
  "needs_receipt",
  "ineligible",
  "claimed",
  "reimbursed",
] as const;
type LedgerStatus = (typeof LEDGER_STATUSES)[number];

export interface LedgerRow {
  ref?: string;
  date: string;
  provider: string;
  amount: number;
  category?: string;
  patient?: string;
  notes?: string;
  status: LedgerStatus;
  ineligible_reason?: string;
  paid_with_hsa?: boolean;
  transaction_id?: string;
  claim_ref?: string;
  claim_sent_date?: string;
  claim_paid_date?: string;
  deposit_transaction_id?: string;
  custodian?: string;
}

// ── CSV ─────────────────────────────────────────────────────────────────────

/** RFC 4180: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) out.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) out.push(row);
  return out;
}

export function csvToRows(text: string): LedgerRow[] {
  const table = parseCsv(text);
  if (table.length < 2)
    throw new ToolInputError(
      "The CSV needs a header row and at least one data row.",
    );
  const header = table[0].map((h) =>
    h.trim().toLowerCase().replace(/\s+/g, "_"),
  );
  for (const need of ["date", "provider", "amount", "status"]) {
    if (!header.includes(need)) {
      throw new ToolInputError(
        `The CSV header is missing the '${need}' column.`,
      );
    }
  }
  return table.slice(1).map((cells) => {
    const r: Row = {};
    header.forEach((h, i) => {
      const v = (cells[i] ?? "").trim();
      if (v !== "") r[h] = v;
    });
    return {
      ...r,
      amount: Number(String(r.amount ?? "").replace(/[$,]/g, "")),
      paid_with_hsa:
        r.paid_with_hsa === undefined
          ? undefined
          : /^(true|yes|y|1)$/i.test(String(r.paid_with_hsa)),
      status: String(r.status ?? "")
        .toLowerCase()
        .replace(/\s+/g, "_"),
    } as LedgerRow;
  });
}

// ── Import ──────────────────────────────────────────────────────────────────

/** Stable ref for a row that has none: same row, same ref, every run. */
async function derivedRef(r: LedgerRow): Promise<string> {
  const key = `${r.date}|${r.provider.trim().toLowerCase()}|${Number(r.amount).toFixed(2)}|${r.patient ?? ""}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 12), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `import:${hex}`;
}

function messageOf(err: unknown): string {
  if (err instanceof ToolInputError) return err.message;
  return "Could not save this row. Try it again on its own.";
}

export async function importLedger(db: Db, userId: string, rows: LedgerRow[]) {
  if (rows.length === 0) throw new ToolInputError("Nothing to import.");
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ToolInputError(
      `At most ${MAX_IMPORT_ROWS} rows per call. Split the ledger and call again; rows already imported are skipped.`,
    );
  }

  // Resolve patients once per distinct value, so a typo fails every row that
  // shares it with the same message instead of the first row only.
  const patients = new Map<string, string | null | Error>();
  for (const r of rows) {
    if (r.patient && !patients.has(r.patient)) {
      try {
        patients.set(r.patient, await resolvePatient(db, userId, r.patient));
      } catch (e) {
        patients.set(r.patient, e as Error);
      }
    }
  }

  const results: Row[] = [];
  const claimGroups = new Map<string, { ids: string[]; rows: LedgerRow[] }>();

  for (const [i, r] of rows.entries()) {
    const line = i + 1;
    try {
      if (!LEDGER_STATUSES.includes(r.status)) {
        throw new ToolInputError(
          `status must be one of ${LEDGER_STATUSES.join(", ")}.`,
        );
      }
      if (
        (r.status === "claimed" || r.status === "reimbursed") &&
        !r.claim_ref
      ) {
        throw new ToolInputError(
          `a ${r.status} row needs a claim_ref naming the claim it was part of.`,
        );
      }
      const patient = r.patient ? patients.get(r.patient) : null;
      if (patient instanceof Error) throw patient;

      const ref = r.ref?.trim() || (await derivedRef(r));
      const eligibility =
        r.status === "ineligible"
          ? "ineligible"
          : r.status === "undecided"
            ? undefined
            : "eligible";
      const out = await addExpense(
        db,
        userId,
        {
          date: r.date,
          provider: r.provider,
          amount: r.amount,
          category: r.category,
          patient_id: patient ?? undefined,
          notes: r.notes,
          transaction_id: r.transaction_id,
          paid_with_hsa: r.paid_with_hsa,
          eligibility,
          ineligible_reason: r.ineligible_reason,
          external_ref: ref,
        },
        "import",
      );
      results.push({
        line,
        ref,
        expense_id: out.id,
        created: out.created,
        ...(out.eligibility_refused
          ? { warning: out.eligibility_refused }
          : {}),
      });

      if (r.claim_ref) {
        const g = claimGroups.get(r.claim_ref) ?? { ids: [], rows: [] };
        g.ids.push(out.id);
        g.rows.push(r);
        claimGroups.set(r.claim_ref, g);
      }
    } catch (err) {
      if (!(err instanceof ToolInputError)) {
        console.error(
          "[mcp] import row failed",
          (err as { code?: string })?.code ?? "unknown",
        );
      }
      results.push({ line, ref: r.ref ?? null, error: messageOf(err) });
    }
  }

  const claims: Row[] = [];
  for (const [claimRef, g] of claimGroups) {
    try {
      const first = (k: keyof LedgerRow) =>
        g.rows.map((r) => r[k]).find((v) => v !== undefined && v !== "") as
          | string
          | undefined;
      const sent = first("claim_sent_date");
      const paid = first("claim_paid_date");
      const deposit = first("deposit_transaction_id");
      const anyPaid =
        g.rows.some((r) => r.status === "reimbursed") ||
        Boolean(paid || deposit);
      const createdOn =
        sent ??
        paid ??
        g.rows
          .map((r) => r.date)
          .sort()
          .at(-1);

      // The ledger is the user's record of claims already filed, so the
      // attestation the app asks for at filing time was made then.
      const claim = await createClaim(
        db,
        {
          expense_ids: g.ids,
          custodian: first("custodian"),
          external_ref: claimRef,
          created_on: createdOn,
          confirmed_no_double_benefit: true,
        },
        "import",
      );

      const { data: current, error } = await db
        .from("substantiation_records")
        .select("status")
        .eq("user_id", userId)
        .eq("id", claim.id)
        .maybeSingle();
      if (error) throw error;
      let status = current?.status as string;

      if (status === "generated") {
        await markClaim(db, {
          id: claim.id,
          status: "sent",
          date: sent ?? paid ?? createdOn,
        });
        status = "sent";
      }
      let difference: number | null = null;
      if (status === "sent" && anyPaid) {
        const p = await markClaim(db, {
          id: claim.id,
          status: "paid",
          date: paid,
          deposit_transaction_id: deposit,
        });
        difference = p.difference ?? null;
        status = "reimbursed";
      }
      claims.push({
        claim_ref: claimRef,
        id: claim.id,
        number: claim.number,
        total: claim.total,
        created: claim.created,
        status:
          status === "reimbursed"
            ? "paid"
            : status === "generated"
              ? "draft"
              : status,
        deposit_difference: difference,
      });
    } catch (err) {
      if (!(err instanceof ToolInputError)) {
        console.error(
          "[mcp] import claim failed",
          (err as { code?: string })?.code ?? "unknown",
        );
      }
      claims.push({ claim_ref: claimRef, error: messageOf(err) });
    }
  }

  const failed =
    results.filter((r) => r.error).length +
    claims.filter((c) => c.error).length;
  return {
    summary: {
      rows: rows.length,
      expenses_created: results.filter((r) => r.created === true).length,
      expenses_already_there: results.filter((r) => r.created === false).length,
      claims: claims.filter((c) => !c.error).length,
      problems: failed,
    },
    rows: results,
    claims,
    note:
      failed > 0
        ? "Fix the rows with an error and run the import again: everything already imported is skipped."
        : "Import complete.",
  };
}
