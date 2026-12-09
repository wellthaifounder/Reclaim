// Tests for the Reclaim MCP endpoint (Claude connector).
//
// Run: deno test --allow-env --allow-net=esm.sh,deno.land,registry.npmjs.org \
//        supabase/functions/mcp/
// (or simply `npm run test:mcp`)
//
// The fake database has no row-level security, so every scoping assertion
// here proves the tools filter by user on their own.

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { FakeDb } from "./fakeDb.ts";
import { tierCandidate } from "./hsaCandidates.ts";
import {
  type Db,
  getTransaction,
  listAccounts,
  listTransactions,
  searchHsaCandidates,
  suggestHsaStatus,
  ToolInputError,
} from "./tools.ts";
import {
  type AuthContext,
  authenticateBearer,
  handle,
  runTool,
} from "./server.ts";

Deno.env.set("SUPABASE_URL", "https://proj.supabase.co");

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ACCT_A = "a1a1a1a1-0000-4000-8000-000000000001";
const ACCT_B = "b1b1b1b1-0000-4000-8000-000000000001";
const INV_A = "11111111-0000-4000-8000-000000000001";
const REC_A = "22222222-0000-4000-8000-000000000001";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function txn(over: Record<string, unknown>) {
  return {
    user_id: A,
    amount: 10,
    signed_amount: 10,
    vendor: null,
    description: "x",
    category: "Other",
    pfc_primary: null,
    pfc_detailed: null,
    merchant_category_code: null,
    plaid_account_id: ACCT_A,
    is_pending: false,
    is_medical: false,
    needs_review: false,
    is_transfer: false,
    classification_reason: null,
    assistant_suggestion: null,
    invoice_id: null,
    notes: null,
    source: "plaid",
    is_split: false,
    split_parent_id: null,
    classification_explanation: null,
    assistant_suggestion_note: null,
    assistant_suggested_at: null,
    ...over,
  };
}

const T = {
  cvs: id(1),
  target: id(2),
  coffee: id(3),
  transfer: id(4),
  refund: id(5),
  vet: id(6),
  costcoNo: id(7),
  dental: id(8),
  otherUser: id(99),
};

function fixture(): FakeDb {
  return new FakeDb({
    plaid_connections: [
      {
        id: "c-a",
        user_id: A,
        institution_name: "Chase",
        encrypted_access_token: "SECRET-TOKEN-A",
        item_id: "item-a",
      },
      {
        id: "c-b",
        user_id: B,
        institution_name: "Other Bank",
        encrypted_access_token: "SECRET-TOKEN-B",
        item_id: "item-b",
      },
    ],
    plaid_accounts: [
      {
        id: ACCT_A,
        user_id: A,
        connection_id: "c-a",
        plaid_account_id: "plaid-raw-a",
        name: "Sapphire",
        official_name: "Chase Sapphire Preferred",
        mask: "1234",
        type: "credit",
        subtype: "credit card",
        is_hsa: false,
        is_active: true,
        created_at: "2026-01-01",
      },
      {
        id: ACCT_B,
        user_id: B,
        connection_id: "c-b",
        plaid_account_id: "plaid-raw-b",
        name: "B checking",
        official_name: null,
        mask: "9999",
        type: "depository",
        subtype: "checking",
        is_hsa: false,
        is_active: true,
        created_at: "2026-01-01",
      },
    ],
    transactions: [
      txn({
        id: T.cvs,
        transaction_date: "2026-03-10",
        amount: 25,
        signed_amount: 25,
        vendor: "CVS Pharmacy",
        description: "CVS/PHARMACY #1234",
        merchant_category_code: "5912",
        pfc_primary: "MEDICAL",
        pfc_detailed: "MEDICAL_PHARMACIES_AND_SUPPLEMENTS",
        is_medical: true,
        classification_reason: "user",
        invoice_id: INV_A,
      }),
      txn({
        id: T.target,
        transaction_date: "2026-03-09",
        amount: 80,
        signed_amount: 80,
        vendor: "Target",
        pfc_primary: "GENERAL_MERCHANDISE",
        pfc_detailed: "GENERAL_MERCHANDISE_SUPERSTORES",
      }),
      txn({
        id: T.coffee,
        transaction_date: "2026-03-08",
        amount: 5,
        signed_amount: 5,
        vendor: "Starbucks",
        pfc_primary: "FOOD_AND_DRINK",
        pfc_detailed: "FOOD_AND_DRINK_COFFEE",
      }),
      txn({
        id: T.transfer,
        transaction_date: "2026-03-07",
        amount: 500,
        signed_amount: 500,
        vendor: "Payment to CVS Card",
        pfc_primary: "LOAN_PAYMENTS",
        is_transfer: true,
      }),
      txn({
        id: T.refund,
        transaction_date: "2026-03-06",
        amount: 12,
        signed_amount: -12,
        vendor: "Walgreens",
      }),
      txn({
        id: T.vet,
        transaction_date: "2026-03-05",
        amount: 200,
        signed_amount: 200,
        vendor: "Banfield Pet Hospital",
        pfc_primary: "MEDICAL",
        pfc_detailed: "MEDICAL_VETERINARY_SERVICES",
      }),
      txn({
        id: T.costcoNo,
        transaction_date: "2026-03-04",
        amount: 150,
        signed_amount: 150,
        vendor: "Costco",
        classification_reason: "user",
        is_medical: false,
      }),
      txn({
        id: T.dental,
        transaction_date: "2026-03-04",
        amount: 300,
        signed_amount: 300,
        vendor: "Bright Smiles Family Practice",
        merchant_category_code: "8021",
        is_pending: true,
        plaid_account_id: null,
      }),
      txn({
        id: T.otherUser,
        user_id: B,
        transaction_date: "2026-03-10",
        amount: 40,
        signed_amount: 40,
        vendor: "CVS Pharmacy",
        merchant_category_code: "5912",
        plaid_account_id: ACCT_B,
      }),
    ],
    mcc_codes: [
      {
        code: "5912",
        description: "Drug Stores and Pharmacies",
        is_medical: true,
        is_reviewable_otc: false,
      },
      {
        code: "8021",
        description: "Dentists and Orthodontists",
        is_medical: true,
        is_reviewable_otc: false,
      },
      {
        code: "5411",
        description: "Grocery Stores",
        is_medical: false,
        is_reviewable_otc: true,
      },
    ],
    invoices: [
      {
        id: INV_A,
        user_id: A,
        title: "CVS prescription",
        vendor: "CVS Pharmacy",
        category: "pharmacy",
        amount: 25,
        service_date: "2026-03-10",
        eligibility_state: "eligible",
        documentation_state: "complete",
        claim_state: "unclaimed",
        lifecycle_status: "eligible",
        patient_name: "Jane Patient",
        npi_number: "1234567890",
      },
    ],
    receipt_invoices: [{ receipt_id: REC_A, invoice_id: INV_A, user_id: A }],
    receipts: [
      {
        id: REC_A,
        user_id: A,
        document_type: "receipt",
        uploaded_at: "2026-03-11T00:00:00Z",
        file_name: "Jane_Patient_rx.pdf",
        file_path: "receipts/a/jane.pdf",
      },
    ],
    receipt_ocr_data: [
      {
        receipt_id: REC_A,
        scan_status: "complete",
        extracted_vendor: "CVS Pharmacy",
        extracted_document_type: "receipt",
        extracted_service_date: "2026-03-10",
        extracted_amount: 25,
        extracted_items: ["Amoxicillin 500mg", 42],
        extracted_patient: "Jane Patient",
        extracted_insurance: "Acme PPO member 555",
        raw_response: "RAW OCR TEXT",
      },
    ],
    transaction_splits: [],
    profiles: [
      {
        id: A,
        assistant_suggestions_enabled: false,
        assistant_writes_enabled: false,
      },
      {
        id: B,
        assistant_suggestions_enabled: true,
        assistant_writes_enabled: true,
      },
    ],
  });
}

const MARCH = { start_date: "2026-03-01", end_date: "2026-03-31" };
const db = (f: FakeDb) => f as unknown as Db;

// ── Auth scoping ────────────────────────────────────────────────────────────

Deno.test("list_transactions never returns another user's rows", async () => {
  const f = fixture();
  const res = await listTransactions(db(f), A, { ...MARCH, limit: 200 });
  assertEquals(res.transactions.length, 8);
  assertFalse(res.transactions.some((t) => t.id === T.otherUser));
});

Deno.test("get_transaction on another user's id returns nothing", async () => {
  const res = await getTransaction(db(fixture()), A, T.otherUser);
  assertEquals(res, null);
});

Deno.test(
  "list_accounts is scoped and never touches access tokens",
  async () => {
    const f = fixture();
    const res = await listAccounts(db(f), A);
    assertEquals(
      res.accounts.map((a) => a.id),
      [ACCT_A],
    );
    assertEquals(res.accounts[0].institution, "Chase");
    assertEquals(res.accounts[0].mask, "1234");
    const out = JSON.stringify(res);
    assertFalse(out.includes("SECRET-TOKEN"));
    assertFalse(out.includes("plaid-raw"));
    for (const s of f.selects) {
      assertFalse(s.columns.includes("*"), `SELECT * on ${s.table}`);
      assertFalse(s.columns.includes("encrypted_access_token"));
      assertFalse(s.columns.includes("item_id"));
    }
  },
);

Deno.test(
  "an id belonging to another user cannot be used as a filter to reach their rows",
  async () => {
    const res = await listTransactions(db(fixture()), A, {
      ...MARCH,
      account_id: ACCT_B,
    });
    assertEquals(res.transactions.length, 0);
  },
);

Deno.test("search_hsa_candidates only scans the caller's rows", async () => {
  const res = await searchHsaCandidates(db(fixture()), A, MARCH);
  const ids = [...res.likely, ...res.maybe].map((t) => t.id);
  assertFalse(ids.includes(T.otherUser));
});

// ── list_transactions ───────────────────────────────────────────────────────

Deno.test(
  "list_transactions shapes rows with category, MCC, account and pending flag",
  async () => {
    const res = await listTransactions(db(fixture()), A, MARCH);
    const cvs = res.transactions.find((t) => t.id === T.cvs)!;
    assertEquals(cvs.date, "2026-03-10");
    assertEquals(cvs.amount, 25);
    assertEquals(cvs.merchant, "CVS Pharmacy");
    assertEquals(cvs.mcc, "5912");
    assertEquals(
      cvs.category.pfc_detailed,
      "MEDICAL_PHARMACIES_AND_SUPPLEMENTS",
    );
    assertEquals(cvs.account, {
      id: ACCT_A,
      name: "Sapphire",
      institution: "Chase",
      mask: "1234",
    });
    assertEquals(cvs.review_status, "you_confirmed_healthcare");
    assertEquals(cvs.has_expense, true);
    const dental = res.transactions.find((t) => t.id === T.dental)!;
    assertEquals(dental.pending, true);
    assertEquals(dental.account, null);
    const refund = res.transactions.find((t) => t.id === T.refund)!;
    assertEquals(refund.direction, "credit");
  },
);

Deno.test("list_transactions paginates without gaps or repeats", async () => {
  const f = fixture();
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const res = await listTransactions(db(f), A, {
      ...MARCH,
      limit: 3,
      cursor,
    });
    seen.push(...res.transactions.map((t) => t.id));
    cursor = res.next_cursor ?? undefined;
    pages++;
  } while (cursor && pages < 10);
  assertEquals(pages, 3);
  assertEquals(seen.length, 8);
  assertEquals(new Set(seen).size, 8);
  // Newest first; ties on date broken by id descending.
  assertEquals(seen[0], T.cvs);
  assertEquals(seen.slice(-2), [T.dental, T.costcoNo]);
});

Deno.test("list_transactions filters", async () => {
  const f = fixture();
  const ids = async (extra: Record<string, unknown>) =>
    (await listTransactions(db(f), A, { ...MARCH, ...extra })).transactions
      .map((t) => t.id)
      .sort();

  assertEquals(await ids({ merchant: "cvs" }), [T.cvs, T.transfer].sort());
  assertEquals(await ids({ category: "MEDICAL" }), [T.cvs, T.vet].sort());
  assertEquals(await ids({ category: "medical_veterinary_services" }), [T.vet]);
  assertEquals(
    await ids({ min_amount: 100, max_amount: 300 }),
    [T.vet, T.costcoNo, T.dental].sort(),
  );
  assertEquals((await ids({ account_id: ACCT_A })).length, 7);
  assertEquals(
    await ids({ start_date: "2026-03-09", end_date: "2026-03-09" }),
    [T.target],
  );
});

Deno.test(
  "list_transactions rejects malformed input before querying",
  async () => {
    const f = fixture();
    const bad: Record<string, unknown>[] = [
      { start_date: "2026-3-1", end_date: "2026-03-31" },
      { start_date: "2026-03-31", end_date: "2026-03-01" },
      { start_date: "2010-01-01", end_date: "2026-03-01" },
      { ...MARCH, cursor: "not-a-cursor" },
      {
        ...MARCH,
        cursor: btoa(JSON.stringify({ d: "2026-03-01),user_id.eq.x", i: A })),
      },
      { ...MARCH, account_id: "x,user_id.neq.null" },
      { ...MARCH, category: "MEDICAL),or(user_id.neq.null" },
      { ...MARCH, merchant: "%%" },
    ];
    for (const input of bad) {
      await assertRejects(
        () => listTransactions(db(f), A, input as never),
        ToolInputError,
      );
    }
    assertEquals(f.selects.filter((s) => s.table === "transactions").length, 0);
  },
);

// ── get_transaction ─────────────────────────────────────────────────────────

Deno.test(
  "get_transaction follows the expense to its documents and line items",
  async () => {
    const res = (await getTransaction(db(fixture()), A, T.cvs))!;
    assertEquals(res.expense?.id, INV_A);
    assertEquals(res.expense?.eligibility, "eligible");
    assertEquals(res.documents.length, 1);
    assertEquals(res.documents[0].provider, "CVS Pharmacy");
    assertEquals(res.documents[0].line_items, ["Amoxicillin 500mg"]);
  },
);

Deno.test(
  "get_transaction never returns patient names, insurance, file names or raw OCR",
  async () => {
    const f = fixture();
    const out = JSON.stringify(await getTransaction(db(f), A, T.cvs));
    for (const secret of [
      "Jane Patient",
      "Jane_Patient_rx.pdf",
      "receipts/a/jane.pdf",
      "Acme PPO",
      "RAW OCR TEXT",
      "1234567890",
    ]) {
      assertFalse(out.includes(secret), `leaked: ${secret}`);
    }
    for (const s of f.selects) {
      assertFalse(s.columns.includes("*"), `SELECT * on ${s.table}`);
    }
  },
);

Deno.test("get_transaction rejects a malformed id", async () => {
  await assertRejects(
    () => getTransaction(db(fixture()), A, "1 or 1=1"),
    ToolInputError,
  );
});

// ── search_hsa_candidates ───────────────────────────────────────────────────

Deno.test(
  "search_hsa_candidates tiers likely, maybe, and excluded spending",
  async () => {
    const res = await searchHsaCandidates(db(fixture()), A, MARCH);
    const likely = res.likely.map((t) => t.id).sort();
    const maybe = res.maybe.map((t) => t.id);
    assertEquals(likely, [T.cvs, T.dental].sort());
    assertEquals(maybe, [T.target]);
    // transfer, refund, vet, coffee, and the Costco the user ruled out.
    for (const gone of [T.transfer, T.refund, T.vet, T.coffee, T.costcoNo]) {
      assertFalse([...likely, ...maybe].includes(gone));
    }
    const dental = res.likely.find((t) => t.id === T.dental)!;
    assertStringIncludes(dental.reasons[0], "8021");
    assertEquals(res.summary.likely_total, 325);
    assertEquals(res.summary.maybe_count, 1);
  },
);

Deno.test("tierCandidate: brand names match on word boundaries only", () => {
  const base = {
    vendor: null,
    description: null,
    merchant_category_code: null,
    pfc_primary: null,
    pfc_detailed: null,
    signed_amount: 10,
    is_medical: false,
    is_transfer: false,
    classification_reason: null,
  };
  const none = new Map();
  assertEquals(
    tierCandidate({ ...base, vendor: "Walgreens #88" }, none)?.tier,
    "likely",
  );
  assertEquals(
    tierCandidate({ ...base, vendor: "Costco Wholesale" }, none)?.tier,
    "maybe",
  );
  assertEquals(
    tierCandidate({ ...base, vendor: "Amazon.com" }, none)?.tier,
    "maybe",
  );
  assertEquals(
    tierCandidate({ ...base, vendor: "Targeted Ads LLC" }, none),
    null,
  );
  assertEquals(
    tierCandidate(
      { ...base, merchant_category_code: "5411" },
      new Map([
        [
          "5411",
          {
            description: "Grocery Stores",
            is_medical: false,
            is_reviewable_otc: true,
          },
        ],
      ]),
    )?.tier,
    "maybe",
  );
});

// ── set_hsa_status (suggestion) ─────────────────────────────────────────────

Deno.test(
  "set_hsa_status passes the suggestion to the database check",
  async () => {
    const f = fixture();
    f.rpcHandlers.suggest_hsa_status = () => "suggested";
    const out = await suggestHsaStatus(
      db(f),
      { id: T.target, status: "eligible", note: "Allergy medicine on receipt" },
      "client-1",
    );
    assertEquals(out, "suggested");
    assertEquals(f.rpcCalls[0], {
      fn: "suggest_hsa_status",
      args: {
        p_transaction_id: T.target,
        p_suggestion: "eligible",
        p_note: "Allergy medicine on receipt",
        p_client_id: "client-1",
      },
    });
  },
);

Deno.test(
  "set_hsa_status refuses statuses other than eligible/ineligible",
  async () => {
    await assertRejects(
      () =>
        suggestHsaStatus(
          db(fixture()),
          { id: T.target, status: "claimed" as never },
          "c",
        ),
      ToolInputError,
    );
  },
);

// ── Rate limit and ledger ───────────────────────────────────────────────────

Deno.test(
  "runTool refuses when over the rate limit and does not run the tool",
  async () => {
    const f = fixture();
    f.rpcHandlers.mcp_begin_tool_call = () => null;
    let ran = false;
    const res = await runTool(
      { db: db(f), clientId: "c" },
      "list_accounts",
      () => {
        ran = true;
        return Promise.resolve({});
      },
    );
    assert(res.isError);
    assertStringIncludes(res.content[0].text, "Rate limit");
    assertFalse(ran);
  },
);

Deno.test(
  "runTool records outcome, count and duration — never arguments",
  async () => {
    const f = fixture();
    f.rpcHandlers.mcp_begin_tool_call = () => "call-1";
    f.rpcHandlers.mcp_finish_tool_call = () => null;
    const res = await runTool(
      { db: db(f), clientId: "c" },
      "list_accounts",
      () => listAccounts(db(f), A),
    );
    assertFalse(res.isError);
    const finish = f.rpcCalls.find((c) => c.fn === "mcp_finish_tool_call")!;
    assertEquals(finish.args.p_id, "call-1");
    assertEquals(finish.args.p_status, "ok");
    assertEquals(finish.args.p_result_count, 1);
    assertEquals(typeof finish.args.p_duration_ms, "number");
    const begin = f.rpcCalls.find((c) => c.fn === "mcp_begin_tool_call")!;
    assertEquals(Object.keys(begin.args).sort(), ["p_client_id", "p_tool"]);
  },
);

Deno.test(
  "runTool hides unexpected errors behind a generic message",
  async () => {
    const f = fixture();
    f.rpcHandlers.mcp_begin_tool_call = () => "call-2";
    f.rpcHandlers.mcp_finish_tool_call = () => null;
    const res = await runTool(
      { db: db(f), clientId: "c" },
      "get_transaction",
      () => Promise.reject(new Error("relation secret_table does not exist")),
    );
    assert(res.isError);
    assertFalse(res.content[0].text.includes("secret_table"));
    const finish = f.rpcCalls.find((c) => c.fn === "mcp_finish_tool_call")!;
    assertEquals(finish.args.p_status, "error");
  },
);

// ── HTTP surface ────────────────────────────────────────────────────────────

const ENDPOINT = "https://proj.supabase.co/functions/v1/mcp";
const deny = () =>
  Promise.reject(new Error("authenticator must not be called"));

Deno.test(
  "no token: 401 with the resource-metadata pointer clients follow",
  async () => {
    const res = await handle(
      new Request(ENDPOINT, { method: "POST", body: "{}" }),
      (r) => authenticateBearer(r),
    );
    assertEquals(res.status, 401);
    assertStringIncludes(
      res.headers.get("WWW-Authenticate") ?? "",
      `resource_metadata="${ENDPOINT}/oauth-protected-resource"`,
    );
    assertEquals(res.headers.get("Access-Control-Allow-Origin"), null);
  },
);

Deno.test("malformed Authorization header: 401", async () => {
  const res = await handle(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { Authorization: "Basic abc" },
    }),
    (r) => authenticateBearer(r),
  );
  assertEquals(res.status, 401);
});

Deno.test(
  "protected resource metadata names Supabase Auth as the authorization server",
  async () => {
    const res = await handle(
      new Request(`${ENDPOINT}/oauth-protected-resource`),
      deny,
    );
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.resource, ENDPOINT);
    assertEquals(body.authorization_servers, [
      "https://proj.supabase.co/auth/v1",
    ]);
  },
);

Deno.test(
  "a browser origin outside the allowlist is refused before auth",
  async () => {
    const res = await handle(
      new Request(ENDPOINT, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      }),
      deny,
    );
    assertEquals(res.status, 403);
  },
);

Deno.test("unknown sub-paths are 404, not the MCP endpoint", async () => {
  const res = await handle(new Request(`${ENDPOINT}/admin`), deny);
  assertEquals(res.status, 404);
});

// ── MCP protocol, end to end through the SDK ────────────────────────────────

function authAs(f: FakeDb, userId: string) {
  return () =>
    Promise.resolve({
      userId,
      clientId: "client-1",
      db: f as unknown as AuthContext["db"],
    } as AuthContext);
}

async function rpc(
  f: FakeDb,
  userId: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await handle(
    new Request(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    authAs(f, userId),
  );
  assertEquals(res.status, 200);
  const text = await res.text();
  // Streamable HTTP may answer as JSON or as a one-event SSE stream.
  const payload = text.trim().startsWith("{")
    ? text
    : text
        .split("\n")
        .find((l) => l.startsWith("data:"))!
        .slice(5);
  return JSON.parse(payload);
}

function withLedger(f: FakeDb) {
  f.rpcHandlers.mcp_begin_tool_call = () => "call";
  f.rpcHandlers.mcp_finish_tool_call = () => null;
  return f;
}

Deno.test(
  "tools/list offers the read tools, and writes only when switched on",
  async () => {
    const f = withLedger(fixture());
    const off = await rpc(f, A, "tools/list");
    const names = off.result.tools.map((t: { name: string }) => t.name).sort();
    assertEquals(names, [
      "get_transaction",
      "list_accounts",
      "list_claims",
      "list_expenses",
      "list_family_members",
      "list_transactions",
      "search_hsa_candidates",
    ]);
    for (const t of off.result.tools)
      assertEquals(t.annotations.readOnlyHint, true);

    const on = await rpc(f, B, "tools/list");
    const onNames = on.result.tools.map((t: { name: string }) => t.name);
    for (const w of [
      "set_hsa_status",
      "add_expense",
      "update_expense_status",
      "attach_document",
      "create_claim",
      "mark_claim",
      "import_ledger",
    ]) {
      assert(onNames.includes(w), `${w} offered when switched on`);
    }
    for (const t of on.result.tools) {
      if (
        !t.name.startsWith("list_") &&
        !t.name.startsWith("get_") &&
        !t.name.startsWith("search_")
      ) {
        assertEquals(t.annotations.readOnlyHint, false, t.name);
      }
    }
  },
);

Deno.test("tools/call runs a tool as the signed-in user", async () => {
  const f = withLedger(fixture());
  const out = await rpc(f, A, "tools/call", {
    name: "list_transactions",
    arguments: { ...MARCH, merchant: "cvs pharmacy" },
  });
  const body = JSON.parse(out.result.content[0].text);
  assertEquals(
    body.transactions.map((t: { id: string }) => t.id),
    [T.cvs],
  );
});

Deno.test(
  "tools/call rejects arguments that fail the input schema",
  async () => {
    const f = withLedger(fixture());
    const out = await rpc(f, A, "tools/call", {
      name: "list_transactions",
      arguments: { start_date: "yesterday", end_date: "2026-03-31" },
    });
    assert(
      out.error || out.result?.isError,
      "schema violation must not succeed",
    );
  },
);
