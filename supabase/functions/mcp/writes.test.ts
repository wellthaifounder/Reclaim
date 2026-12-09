// Tests for the expense / claim tools and the ledger import.
//
// The database functions themselves (guards, locks, idempotency) are exercised
// against a real Postgres in the PR's verification; these tests cover what the
// edge function adds on top: user scoping of reads, never returning patient
// names, mapping database refusals to messages, and the import's sequencing.

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { FakeDb } from "./fakeDb.ts";
import { type Db, ToolInputError } from "./tools.ts";
import {
  addExpense,
  attachDocument,
  listClaims,
  listExpenses,
  listFamilyMembers,
  markClaim,
  resolvePatient,
  type StorageDb,
  toToolError,
} from "./writes.ts";
import { csvToRows, importLedger, parseCsv } from "./ledgerImport.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SELF_A = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const KID_A = "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SELF_B = "33333333-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const INV_A = "44444444-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INV_B = "55555555-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REC_A = "66666666-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REC_B = "77777777-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function fixture(): FakeDb {
  return new FakeDb({
    family_members: [
      {
        id: SELF_A,
        user_id: A,
        name: "Owen Example",
        relationship: "self",
        qualifies_for_hsa: true,
        is_active: true,
        created_at: "2026-01-01",
      },
      {
        id: KID_A,
        user_id: A,
        name: "Kiddo Example",
        relationship: "child",
        qualifies_for_hsa: true,
        is_active: true,
        created_at: "2026-01-02",
      },
      {
        id: SELF_B,
        user_id: B,
        name: "Someone Else",
        relationship: "self",
        qualifies_for_hsa: true,
        is_active: true,
        created_at: "2026-01-01",
      },
    ],
    invoices: [
      {
        id: INV_A,
        user_id: A,
        vendor: "Dr Lee Dental",
        amount: 200,
        amount_paid: 200,
        reimbursable_amount: 200,
        reimbursed_amount: 50,
        service_date: "2026-04-02",
        patient_id: KID_A,
        patient_name: "Kiddo Example",
        eligibility_state: "eligible",
        documentation_state: "complete",
        claim_state: "locked_in_request",
        lifecycle_status: "submitted",
        submitted_record_id: REC_A,
        source: "import",
        external_ref: "row-1",
      },
      {
        id: INV_B,
        user_id: B,
        vendor: "Other Person Clinic",
        amount: 99,
        service_date: "2026-04-03",
        patient_name: "Someone Else",
        eligibility_state: "eligible",
        claim_state: "unclaimed",
        lifecycle_status: "eligible",
      },
    ],
    substantiation_records: [
      {
        id: REC_A,
        user_id: A,
        record_number: "RCM-2026-0001",
        tax_year: 2026,
        status: "sent",
        purpose: "claim",
        total_amount: 150,
        generated_at: "2026-05-01T12:00:00Z",
        sent_at: "2026-05-02T12:00:00Z",
        custodian: "Optum Bank",
        source: "import",
        external_ref: "claim-A",
      },
      {
        id: REC_B,
        user_id: B,
        record_number: "RCM-2026-0001",
        tax_year: 2026,
        status: "sent",
        purpose: "claim",
        total_amount: 99,
        generated_at: "2026-05-01T12:00:00Z",
      },
    ],
    substantiation_record_items: [
      {
        substantiation_record_id: REC_A,
        invoice_id: INV_A,
        amount_at_submission: 150,
        patient_name_at_submission: "Kiddo Example",
      },
      {
        substantiation_record_id: REC_B,
        invoice_id: INV_B,
        amount_at_submission: 99,
      },
    ],
    receipts: [],
    profiles: [{ id: A, assistant_writes_enabled: true }],
  });
}

const db = (f: FakeDb) => f as unknown as Db;
const APRIL = { start_date: "2026-04-01", end_date: "2026-04-30" };

// ── Reads ───────────────────────────────────────────────────────────────────

Deno.test(
  "list_expenses is scoped to the caller and never names a patient",
  async () => {
    const f = fixture();
    const out = await listExpenses(db(f), A, APRIL);
    assertEquals(
      out.expenses.map((e) => e.id),
      [INV_A],
    );
    const e = out.expenses[0];
    assertEquals(e.status, "claimed");
    assertEquals(e.left_to_claim, 150);
    assertEquals(e.claim, { id: REC_A, number: "RCM-2026-0001" });
    assertEquals(e.patient, { id: KID_A, label: "Child 1" });
    const text = JSON.stringify(out);
    assertFalse(text.includes("Kiddo"), "patient name leaked");
    assertFalse(text.includes("Someone Else"));
    // The column list must not even ask for the name.
    for (const s of f.selects.filter((s) => s.table === "invoices")) {
      assertFalse(s.columns.includes("patient_name"));
    }
  },
);

Deno.test(
  "list_expenses status filter maps to the computed status",
  async () => {
    const f = fixture();
    assertEquals(
      (await listExpenses(db(f), A, { ...APRIL, status: "eligible" })).expenses,
      [],
    );
    assertEquals(
      (await listExpenses(db(f), A, { ...APRIL, status: "claimed" })).expenses
        .length,
      1,
    );
  },
);

Deno.test("list_family_members returns labels, not names", async () => {
  const out = await listFamilyMembers(db(fixture()), A);
  assertEquals(
    out.family_members.map((m) => m.label),
    ["You", "Child 1"],
  );
  assertFalse(JSON.stringify(out).includes("Example"));
});

Deno.test("list_claims is scoped and carries its expenses", async () => {
  const out = await listClaims(db(fixture()), A, {});
  assertEquals(out.claims.length, 1);
  assertEquals(out.claims[0].status, "sent");
  assertEquals(out.claims[0].expenses, [{ expense_id: INV_A, amount: 150 }]);
  assertFalse(JSON.stringify(out).includes("Kiddo"));
});

Deno.test(
  "resolvePatient maps 'self' within the caller's own family only",
  async () => {
    const f = fixture();
    assertEquals(await resolvePatient(db(f), A, "self"), SELF_A);
    assertEquals(await resolvePatient(db(f), B, "me"), SELF_B);
    await assertRejects(
      () => resolvePatient(db(f), A, "spouse"),
      ToolInputError,
    );
    await assertRejects(
      () => resolvePatient(db(f), A, "Kiddo"),
      ToolInputError,
    );
  },
);

// ── Error mapping ───────────────────────────────────────────────────────────

Deno.test(
  "database refusals become messages; everything else stays generic",
  () => {
    const locked = toToolError({
      message:
        "MCP_LOCKED: Dr Lee is in a claim that was already sent or paid, so its eligibility cannot change",
    });
    assert(locked instanceof ToolInputError);
    assertStringIncludes(locked.message, "already sent");

    const off = toToolError({ message: "WRITES_DISABLED: x" });
    assert(off instanceof ToolInputError);
    assertStringIncludes(off.message, "Settings");

    const dup = toToolError({
      code: "23505",
      message:
        'duplicate key value violates unique constraint "idx_record_items_one_live_claim"',
    });
    assert(dup instanceof ToolInputError);

    const other = { code: "42P01", message: 'relation "x" does not exist' };
    assertEquals(toToolError(other), other);
  },
);

// ── Writes ──────────────────────────────────────────────────────────────────

Deno.test(
  "add_expense sets eligibility only on a newly created expense",
  async () => {
    const f = fixture();
    let created = true;
    f.rpcHandlers.mcp_add_expense = () => [{ expense_id: INV_A, created }];
    f.rpcHandlers.mcp_set_expense_eligibility = (a) => a.p_status;

    const first = await addExpense(db(f), A, {
      date: "2026-04-02",
      provider: "Dr Lee Dental",
      amount: 200,
      patient_id: "self",
      eligibility: "eligible",
      external_ref: "row-1",
    });
    assertEquals(first, {
      id: INV_A,
      created: true,
      eligibility: "eligible",
      eligibility_refused: null,
    });
    const add = f.rpcCalls.find((c) => c.fn === "mcp_add_expense")!;
    assertEquals(add.args.p_patient_id, SELF_A);
    assertEquals(add.args.p_source, "claude");

    created = false;
    f.rpcCalls = [];
    const again = await addExpense(db(f), A, {
      date: "2026-04-02",
      provider: "Dr Lee Dental",
      amount: 200,
      eligibility: "ineligible",
      external_ref: "row-1",
    });
    assertEquals(again.created, false);
    assertFalse(f.rpcCalls.some((c) => c.fn === "mcp_set_expense_eligibility"));
  },
);

Deno.test("mark_claim paid reports the deposit difference", async () => {
  const f = fixture();
  f.rpcHandlers.mcp_mark_claim_paid = () => [
    {
      record_number: "RCM-2026-0001",
      expenses_closed: 1,
      amount_applied: 150,
      deposit_amount: 145.02,
      difference: -4.98,
    },
  ];
  const out = await markClaim(db(f), {
    id: REC_A,
    status: "paid",
    deposit_transaction_id: "88888888-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  });
  assertEquals(out.difference, -4.98);
  await assertRejects(
    () =>
      markClaim(db(f), {
        id: REC_A,
        status: "sent",
        deposit_transaction_id: "88888888-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    ToolInputError,
  );
});

Deno.test(
  "attach_document refuses another user's expense and never stores the caller's file name in the path",
  async () => {
    const f = fixture();
    const sdb = f as unknown as StorageDb;
    const pdf = btoa("%PDF-1.4 test");
    await assertRejects(
      () =>
        attachDocument(sdb, A, {
          expense_id: INV_B,
          file_name: "x.pdf",
          content_type: "application/pdf",
          data_base64: pdf,
        }),
      ToolInputError,
    );
    assertEquals(f.uploads.length, 0);

    await attachDocument(sdb, A, {
      expense_id: INV_A,
      file_name: "Kiddo Example dentist.pdf",
      content_type: "application/pdf",
      data_base64: pdf,
    });
    assertEquals(f.uploads.length, 1);
    assert(f.uploads[0].path.startsWith(`${A}/${INV_A}/`));
    assertFalse(f.uploads[0].path.includes("Kiddo"));
    assertEquals(f.tables.receipts[0].invoice_id, INV_A);
  },
);

// ── Import ──────────────────────────────────────────────────────────────────

Deno.test("parseCsv handles quotes, commas and newlines in fields", () => {
  assertEquals(parseCsv('a,b\n"x, y","say ""hi""\nthere"\r\n'), [
    ["a", "b"],
    ["x, y", 'say "hi"\nthere'],
  ]);
  const rows = csvToRows(
    'Date,Provider,Amount,Status,Claim Ref,Paid With HSA\n2026-04-02,Dr Lee,"$1,200.50",Reimbursed,C1,no\n',
  );
  assertEquals(rows[0].amount, 1200.5);
  assertEquals(rows[0].status, "reimbursed");
  assertEquals(rows[0].claim_ref, "C1");
  assertEquals(rows[0].paid_with_hsa, false);
});

Deno.test(
  "import creates expenses, then one claim per claim_ref marked sent and paid with its dates",
  async () => {
    const f = fixture();
    let n = 0;
    f.rpcHandlers.mcp_add_expense = () => [
      {
        expense_id: `99999999-aaaa-4aaa-8aaa-00000000000${++n}`,
        created: true,
      },
    ];
    f.rpcHandlers.mcp_set_expense_eligibility = (a) => a.p_status;
    const NEW_REC = "aaaaaaaa-0000-4000-8000-000000000001";
    f.tables.substantiation_records.push({
      id: NEW_REC,
      user_id: A,
      status: "generated",
      purpose: "claim",
    });
    f.rpcHandlers.mcp_create_claim = () => [
      {
        record_id: NEW_REC,
        record_number: "RCM-2026-0002",
        total_amount: 60,
        expense_count: 2,
        created: true,
      },
    ];
    f.rpcHandlers.mcp_mark_claim_sent = () => [
      { record_number: "RCM-2026-0002", expenses_locked: 2 },
    ];
    f.rpcHandlers.mcp_mark_claim_paid = () => [
      {
        record_number: "RCM-2026-0002",
        expenses_closed: 2,
        amount_applied: 60,
        deposit_amount: null,
        difference: null,
      },
    ];

    const out = await importLedger(db(f), A, [
      {
        ref: "r1",
        date: "2026-03-01",
        provider: "CVS",
        amount: 20,
        status: "reimbursed",
        claim_ref: "Optum 0417",
        claim_sent_date: "2026-04-17",
        claim_paid_date: "2026-04-25",
      },
      {
        ref: "r2",
        date: "2026-03-05",
        provider: "Lab",
        amount: 40,
        status: "reimbursed",
        claim_ref: "Optum 0417",
      },
      {
        ref: "r3",
        date: "2026-03-06",
        provider: "Target",
        amount: 9,
        status: "ineligible",
        ineligible_reason: "cosmetic",
      },
      {
        ref: "r4",
        date: "2026-03-07",
        provider: "Clinic",
        amount: 30,
        status: "claimed",
      },
      {
        ref: "r5",
        date: "2026-03-08",
        provider: "Clinic",
        amount: 30,
        status: "eligible",
        patient: "spouse",
      },
    ]);

    assertEquals(out.summary.expenses_created, 3);
    assertEquals(out.summary.claims, 1);
    assertEquals(out.summary.problems, 2);
    assertStringIncludes(
      out.rows.find((r) => r.ref === "r4")!.error,
      "claim_ref",
    );
    assertStringIncludes(out.rows.find((r) => r.ref === "r5")!.error, "spouse");

    const fns = f.rpcCalls.map((c) => c.fn);
    assertEquals(fns.filter((x) => x === "mcp_add_expense").length, 3);
    const create = f.rpcCalls.find((c) => c.fn === "mcp_create_claim")!;
    assertEquals(create.args.p_external_ref, "Optum 0417");
    assertEquals(create.args.p_source, "import");
    assertEquals(create.args.p_invoice_ids.length, 2);
    const sent = f.rpcCalls.find((c) => c.fn === "mcp_mark_claim_sent")!;
    assertEquals(sent.args.p_sent_at, "2026-04-17T12:00:00Z");
    const paid = f.rpcCalls.find((c) => c.fn === "mcp_mark_claim_paid")!;
    assertEquals(paid.args.p_paid_at, "2026-04-25T12:00:00Z");
    assert(
      fns.indexOf("mcp_mark_claim_sent") < fns.indexOf("mcp_mark_claim_paid"),
    );
    assertEquals(out.claims[0].status, "paid");
  },
);

Deno.test(
  "re-running an import skips a claim that is already paid",
  async () => {
    const f = fixture();
    f.rpcHandlers.mcp_add_expense = () => [
      { expense_id: INV_A, created: false },
    ];
    f.rpcHandlers.mcp_create_claim = () => [
      {
        record_id: REC_A,
        record_number: "RCM-2026-0001",
        total_amount: 150,
        expense_count: 1,
        created: false,
      },
    ];
    f.tables.substantiation_records[0].status = "reimbursed";
    const out = await importLedger(db(f), A, [
      {
        ref: "row-1",
        date: "2026-04-02",
        provider: "Dr Lee Dental",
        amount: 200,
        status: "reimbursed",
        claim_ref: "claim-A",
      },
    ]);
    assertEquals(out.summary.expenses_already_there, 1);
    assertFalse(f.rpcCalls.some((c) => c.fn.startsWith("mcp_mark_claim")));
    assertFalse(f.rpcCalls.some((c) => c.fn === "mcp_set_expense_eligibility"));
    assertEquals(out.claims[0].status, "paid");
  },
);
