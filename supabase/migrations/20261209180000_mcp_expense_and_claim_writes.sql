-- Claude connector, part 2: expenses and claims are writable from Claude.
--
-- Founder decision 2026-12-09 (supersedes the suggestions-only model in
-- 20261209120000 for these tools): what a connected assistant adds or changes
-- through the connector counts as the account holder's own action. The goal is
-- for Reclaim to be the single HSA ledger that Claude both reads and keeps up
-- to date, including a one-time import of a ledger kept elsewhere.
--
-- Nothing here relaxes an existing guard. Every function below goes through
-- the same machinery the app uses, so the double-claim lock, the HSA-card
-- refusal, the "nothing left to claim" check and the date-of-care / family
-- gates all still hold:
--
--   * claims are built from substantiatable_expenses(), the same superset the
--     claim generator reads, and their items pass guard_record_item_insert;
--   * "sent" goes through mark_record_sent, which owns the claim lock;
--   * "eligible" is refused while expense_eligibility_gates says a fact (date
--     of care before the HSA existed, a non-dependant patient) rules it out.
--
-- What is new:
--   1. A second, separate switch for writes (assistant_writes_enabled), default
--      OFF. Supabase's OAuth server has no custom scopes, so this switch is the
--      "write scope". Every function re-checks it; the edge function only
--      decides whether to advertise the tools.
--   2. Provenance: invoices.source gains 'claude' and 'import'; claims gain a
--      `source` column. An `external_ref` on both makes an import idempotent --
--      re-running the same ledger never duplicates a row.
--   3. Six functions: add expense, set eligibility, create claim, mark claim
--      sent (with the real sent date, for history), mark claim paid (with or
--      without a deposit -- the manual link the deposit matcher could not make).

-- ── 1. The write switch ───────────────────────────────────────────────────
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS assistant_writes_enabled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.profiles.assistant_writes_enabled IS
  'When true, a connected assistant (MCP connector) may add and update expenses and claims as the user. Separate from assistant_suggestions_enabled. Read access depends on neither.';

-- ── 2. Provenance and idempotency ─────────────────────────────────────────
COMMENT ON COLUMN public.invoices.source IS
  'Reclaim: how this invoice was created -- one of wizard | manual | plaid | email | claude | import. NULL for pre-existing rows.';

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS external_ref TEXT
    CHECK (external_ref IS NULL OR (length(external_ref) BETWEEN 1 AND 200));

COMMENT ON COLUMN public.invoices.external_ref IS
  'Caller-chosen id for an expense created through the connector or an import (e.g. the row id in the user''s old ledger). Unique per user, so re-importing is a no-op.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_user_external_ref
  ON public.invoices (user_id, external_ref)
  WHERE external_ref IS NOT NULL;

ALTER TABLE public.substantiation_records
  ADD COLUMN IF NOT EXISTS source TEXT
    CHECK (source IS NULL OR source IN ('app', 'claude', 'import')),
  ADD COLUMN IF NOT EXISTS external_ref TEXT
    CHECK (external_ref IS NULL OR (length(external_ref) BETWEEN 1 AND 200));

COMMENT ON COLUMN public.substantiation_records.source IS
  'Who created the record: app (NULL for older rows), claude (the connector), or import (a migrated ledger).';
COMMENT ON COLUMN public.substantiation_records.external_ref IS
  'Caller-chosen id for a claim created through the connector, e.g. the custodian''s claim number or the folder name it was filed under. Unique per user.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_substantiation_records_user_external_ref
  ON public.substantiation_records (user_id, external_ref)
  WHERE external_ref IS NOT NULL;

-- ── 3. Shared guard ───────────────────────────────────────────────────────
-- Returns the caller's id, or raises. Every write below starts here.
CREATE OR REPLACE FUNCTION public.mcp_require_writer()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user    UUID := auth.uid();
  v_enabled BOOLEAN;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT assistant_writes_enabled INTO v_enabled
    FROM profiles WHERE id = v_user;
  IF NOT COALESCE(v_enabled, false) THEN
    RAISE EXCEPTION 'WRITES_DISABLED: changes from Claude are turned off in Reclaim Settings';
  END IF;
  RETURN v_user;
END;
$fn$;

-- ── 4. Eligibility ────────────────────────────────────────────────────────
-- Same update the app's "Confirm eligible" / "Not eligible" buttons make,
-- including the confirmed_at timestamp the Medical Expense Record cites.
CREATE OR REPLACE FUNCTION public.mcp_set_expense_eligibility(
  p_invoice_id UUID,
  p_status     TEXT,
  p_reason     TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user   UUID := public.mcp_require_writer();
  v_inv    RECORD;
  v_block  TEXT;
  v_reason TEXT := NULLIF(btrim(left(p_reason, 500)), '');
BEGIN
  IF p_status NOT IN ('eligible', 'ineligible') THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: status must be eligible or ineligible';
  END IF;

  SELECT i.id, i.claim_state, i.vendor
    INTO v_inv
    FROM invoices i
   WHERE i.id = p_invoice_id AND i.user_id = v_user;
  IF v_inv IS NULL THEN
    RAISE EXCEPTION 'MCP_NOT_FOUND: no expense with that id';
  END IF;

  -- Changing the verdict on money already claimed would leave a sent claim
  -- asserting something the ledger no longer says.
  IF v_inv.claim_state IN ('locked_in_request', 'reimbursed') THEN
    RAISE EXCEPTION
      'MCP_LOCKED: % is in a claim that was already sent or paid, so its eligibility cannot change',
      v_inv.vendor;
  END IF;

  IF p_status = 'eligible' THEN
    SELECT g.reason INTO v_block
      FROM expense_eligibility_gates(p_invoice_id) g
     WHERE g.is_blocking
     LIMIT 1;
    IF v_block IS NOT NULL THEN
      RAISE EXCEPTION 'MCP_GATE: %', v_block;
    END IF;
    UPDATE invoices
       SET eligibility_state = 'eligible',
           confirmed_at      = now(),
           ineligible_reason = NULL
     WHERE id = p_invoice_id AND user_id = v_user;
  ELSE
    UPDATE invoices
       SET eligibility_state = 'ineligible',
           confirmed_at      = now(),
           ineligible_reason = COALESCE(v_reason, ineligible_reason)
     WHERE id = p_invoice_id AND user_id = v_user;
  END IF;

  RETURN p_status;
END;
$fn$;

-- ── 5. Add an expense ─────────────────────────────────────────────────────
-- Mirrors ExpenseEntry (no transaction) and ExpenseSplitDialog (with one).
-- Idempotent on external_ref: a repeat returns the existing id, unchanged.
CREATE OR REPLACE FUNCTION public.mcp_add_expense(
  p_service_date   DATE,
  p_provider       TEXT,
  p_amount         NUMERIC,
  p_category       TEXT DEFAULT NULL,
  p_patient_id     UUID DEFAULT NULL,
  p_notes          TEXT DEFAULT NULL,
  p_transaction_id UUID DEFAULT NULL,
  p_paid_with_hsa  BOOLEAN DEFAULT NULL,
  p_external_ref   TEXT DEFAULT NULL,
  p_source         TEXT DEFAULT 'claude'
)
RETURNS TABLE (expense_id UUID, created BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user     UUID := public.mcp_require_writer();
  v_existing UUID;
  v_txn      RECORD;
  v_is_hsa   BOOLEAN := COALESCE(p_paid_with_hsa, false);
  v_provider TEXT := NULLIF(btrim(left(p_provider, 200)), '');
  v_ref      TEXT := NULLIF(btrim(p_external_ref), '');
  v_id       UUID;
BEGIN
  IF p_source NOT IN ('claude', 'import') THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: source must be claude or import';
  END IF;
  IF v_provider IS NULL THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: provider is required';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount > 1000000 THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: amount must be between 0.01 and 1,000,000';
  END IF;
  IF p_service_date IS NULL OR p_service_date > CURRENT_DATE + 1
     OR p_service_date < DATE '2004-01-01' THEN
    -- HSAs began in 2004; anything earlier, or in the future, is a typo.
    RAISE EXCEPTION 'MCP_BAD_INPUT: service date is out of range';
  END IF;

  IF v_ref IS NOT NULL THEN
    SELECT i.id INTO v_existing
      FROM invoices i WHERE i.user_id = v_user AND i.external_ref = v_ref;
    IF v_existing IS NOT NULL THEN
      RETURN QUERY SELECT v_existing, false;
      RETURN;
    END IF;
  END IF;

  IF p_patient_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM family_members f
     WHERE f.id = p_patient_id AND f.user_id = v_user
  ) THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: patient is not on this account''s family list';
  END IF;

  IF p_transaction_id IS NOT NULL THEN
    SELECT t.id, t.amount, t.is_transfer, COALESCE(pa.is_hsa, false) AS is_hsa,
           (SELECT COALESCE(SUM(i.amount_paid), 0) FROM invoices i
             WHERE i.source_transaction_id = t.id) AS allocated
      INTO v_txn
      FROM transactions t
      LEFT JOIN plaid_accounts pa
        ON pa.id = t.plaid_account_id AND pa.user_id = t.user_id
     WHERE t.id = p_transaction_id AND t.user_id = v_user;
    IF v_txn IS NULL THEN
      RAISE EXCEPTION 'MCP_NOT_FOUND: no transaction with that id';
    END IF;
    IF v_txn.is_transfer THEN
      RAISE EXCEPTION 'MCP_BAD_INPUT: that transaction is a transfer between accounts, not a purchase';
    END IF;
    -- Several expenses may share one charge (the $12 of medicine in an $84
    -- store trip, or one hospital payment covering two people), but together
    -- they may not exceed it. trg_invoices_enforce_split_total enforces that
    -- anyway; checking here first turns it into a message Claude can act on.
    IF v_txn.allocated + round(p_amount, 2) > v_txn.amount + 0.005 THEN
      RAISE EXCEPTION
        'MCP_OVER_ALLOCATED: that $% charge already has $% of expenses against it, so $% does not fit; update the existing expense instead',
        round(v_txn.amount, 2), round(v_txn.allocated, 2), round(p_amount, 2);
    END IF;
    -- Money from an HSA account is already a distribution. The account knows
    -- this even when the caller does not say so.
    v_is_hsa := v_is_hsa OR v_txn.is_hsa;
  END IF;

  INSERT INTO invoices (
    user_id, vendor, amount, date, service_date, category, notes, source,
    eligibility_state, documentation_state, claim_state,
    amount_paid, reimbursable_amount, patient_id,
    source_transaction_id, external_ref
  ) VALUES (
    v_user, v_provider, round(p_amount, 2), p_service_date, p_service_date,
    COALESCE(NULLIF(btrim(left(p_category, 100)), ''), 'Medical'),
    NULLIF(btrim(left(p_notes, 2000)), ''),
    p_source,
    'unknown', 'none',
    (CASE WHEN v_is_hsa THEN 'not_reimbursable' ELSE 'unclaimed' END)::expense_claim_state,
    round(p_amount, 2), round(p_amount, 2), p_patient_id,
    p_transaction_id, v_ref
  )
  RETURNING id INTO v_id;

  IF p_transaction_id IS NOT NULL THEN
    -- Same back-link ExpenseSplitDialog writes. invoice_id (the first
    -- expense) is set in the same statement as is_medical, so the auto-capture
    -- trigger sees the link and does not create another expense; is_split
    -- marks a charge that now backs more than one.
    UPDATE transactions t
       SET is_medical            = TRUE,
           needs_review          = FALSE,
           reconciliation_status = 'linked_to_invoice',
           invoice_id            = COALESCE(t.invoice_id, v_id),
           is_split              = (SELECT COUNT(*) > 1 FROM invoices i
                                     WHERE i.source_transaction_id = t.id),
           updated_at            = now()
     WHERE t.id = p_transaction_id AND t.user_id = v_user;
  END IF;

  RETURN QUERY SELECT v_id, true;
END;
$fn$;

-- ── 6. Create a claim ─────────────────────────────────────────────────────
-- The server-side twin of Substantiation.tsx's handleGenerate for a claim:
-- same pool, same snapshot columns, same record-number scheme. Creates a
-- draft ('generated'); sending it is a separate step, as in the app.
CREATE OR REPLACE FUNCTION public.mcp_create_claim(
  p_invoice_ids  UUID[],
  p_attested     BOOLEAN,
  p_custodian    TEXT DEFAULT NULL,
  p_external_ref TEXT DEFAULT NULL,
  p_generated_at TIMESTAMPTZ DEFAULT NULL,
  p_source       TEXT DEFAULT 'claude'
)
RETURNS TABLE (
  record_id     UUID,
  record_number TEXT,
  total_amount  NUMERIC,
  expense_count INTEGER,
  created       BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user      UUID := public.mcp_require_writer();
  v_ref       TEXT := NULLIF(btrim(p_external_ref), '');
  v_ids       UUID[];
  v_existing  RECORD;
  v_found     INTEGER;
  v_bad       TEXT;
  v_years     INTEGER[];
  v_year      INTEGER;
  v_last      TEXT;
  v_seq       INTEGER := 1;
  v_number    TEXT;
  v_total     NUMERIC;
  v_rec_id    UUID;
  v_at        TIMESTAMPTZ := COALESCE(p_generated_at, now());
  v_custodian TEXT := NULLIF(btrim(left(p_custodian, 100)), '');
BEGIN
  IF p_source NOT IN ('claude', 'import') THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: source must be claude or import';
  END IF;
  -- Spec Gate 4. The app will not generate a claim without this statement and
  -- neither will this.
  IF p_attested IS NOT TRUE THEN
    RAISE EXCEPTION 'MCP_ATTESTATION: the account holder must confirm none of these expenses were deducted on Schedule A or reimbursed by an FSA, HRA or insurer';
  END IF;
  IF v_at > now() + interval '1 day' THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: a claim cannot be dated in the future';
  END IF;

  SELECT ARRAY_AGG(DISTINCT x) INTO v_ids FROM UNNEST(p_invoice_ids) AS x;
  IF v_ids IS NULL OR array_length(v_ids, 1) = 0 THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: a claim needs at least one expense';
  END IF;
  IF array_length(v_ids, 1) > 200 THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: at most 200 expenses per claim';
  END IF;

  IF v_ref IS NOT NULL THEN
    SELECT sr.id, sr.record_number, sr.total_amount, sr.expense_count
      INTO v_existing
      FROM substantiation_records sr
     WHERE sr.user_id = v_user AND sr.external_ref = v_ref;
    IF v_existing.id IS NOT NULL THEN
      RETURN QUERY SELECT v_existing.id, v_existing.record_number,
                          v_existing.total_amount, v_existing.expense_count, false;
      RETURN;
    END IF;
  END IF;

  -- substantiatable_expenses() is scoped to auth.uid() and only returns
  -- expenses confirmed eligible; `claimable` is its "still owed" verdict.
  CREATE TEMP TABLE IF NOT EXISTS _mcp_claim_pool ON COMMIT DROP AS
    SELECT * FROM substantiatable_expenses() WHERE false;
  TRUNCATE _mcp_claim_pool;
  INSERT INTO _mcp_claim_pool
    SELECT * FROM substantiatable_expenses() s WHERE s.invoice_id = ANY (v_ids);

  SELECT COUNT(*) INTO v_found FROM _mcp_claim_pool;
  IF v_found < array_length(v_ids, 1) THEN
    SELECT string_agg(x::TEXT, ', ') INTO v_bad
      FROM UNNEST(v_ids) x
     WHERE x NOT IN (SELECT invoice_id FROM _mcp_claim_pool);
    RAISE EXCEPTION 'MCP_NOT_ELIGIBLE: not confirmed eligible (or not found): %', v_bad;
  END IF;

  SELECT string_agg(p.vendor || ' (' || p.invoice_id || ')', ', ') INTO v_bad
    FROM _mcp_claim_pool p WHERE NOT p.claimable;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'MCP_NOT_CLAIMABLE: already claimed, reimbursed, or paid with the HSA card: %', v_bad;
  END IF;

  -- The app builds one claim per tax year; so does this.
  SELECT ARRAY_AGG(DISTINCT p.tax_year) INTO v_years FROM _mcp_claim_pool p;
  IF array_length(v_years, 1) > 1 THEN
    RAISE EXCEPTION 'MCP_MIXED_YEARS: expenses span tax years %; make one claim per year', v_years;
  END IF;
  v_year := v_years[1];

  -- Serialize numbering per user and year: two concurrent claims must not
  -- both read the same "last" number.
  PERFORM pg_advisory_xact_lock(hashtext('record_number:' || v_user::TEXT || ':' || v_year));
  SELECT sr.record_number INTO v_last
    FROM substantiation_records sr
   WHERE sr.user_id = v_user AND sr.tax_year = v_year
   ORDER BY sr.created_at DESC
   LIMIT 1;
  IF v_last ~ '-(\d+)$' THEN
    v_seq := substring(v_last FROM '-(\d+)$')::INTEGER + 1;
  END IF;
  v_number := 'RCM-' || v_year || '-' || lpad(v_seq::TEXT, 4, '0');

  SELECT round(SUM(p.remaining_amount), 2) INTO v_total FROM _mcp_claim_pool p;

  INSERT INTO substantiation_records (
    user_id, record_number, tax_year, generated_at, total_amount,
    expense_count, formats_generated, status, purpose, custodian,
    attested_no_double_benefit, attested_at, source, external_ref
  ) VALUES (
    v_user, v_number, v_year, v_at, v_total,
    v_found, '{}', 'generated', 'claim', v_custodian,
    true, now(), p_source, v_ref
  )
  RETURNING id INTO v_rec_id;

  INSERT INTO substantiation_record_items (
    substantiation_record_id, invoice_id, amount_at_submission,
    vendor_at_submission, date_at_submission, patient_name_at_submission,
    category_at_submission, eligibility_basis_rule_id_at_submission,
    confirmed_at_at_submission, document_manifest_at_submission,
    documentation_state_at_submission
  )
  SELECT v_rec_id, p.invoice_id, p.remaining_amount,
         p.vendor, p.service_date, p.patient_name,
         p.category, p.rule_id,
         p.confirmed_at, p.documents,
         p.documentation_state
    FROM _mcp_claim_pool p;

  RETURN QUERY SELECT v_rec_id, v_number, v_total, v_found, true;
END;
$fn$;

-- ── 7. Mark a claim sent ──────────────────────────────────────────────────
-- mark_record_sent owns the lock; this only adds the real date for a claim
-- that was filed before it was recorded here (an imported history).
CREATE OR REPLACE FUNCTION public.mcp_mark_claim_sent(
  p_record_id UUID,
  p_sent_at   TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (record_number TEXT, expenses_locked INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user UUID := public.mcp_require_writer();
  v_rec  RECORD;
BEGIN
  IF p_sent_at IS NOT NULL AND p_sent_at > now() + interval '1 day' THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: sent date cannot be in the future';
  END IF;

  SELECT * INTO v_rec FROM mark_record_sent(p_record_id);

  IF p_sent_at IS NOT NULL THEN
    UPDATE substantiation_records sr
       SET sent_at = p_sent_at
     WHERE sr.id = p_record_id AND sr.user_id = v_user AND sr.status = 'sent';
    UPDATE invoices i
       SET submitted_at = p_sent_at
      FROM substantiation_record_items sri
     WHERE sri.substantiation_record_id = p_record_id
       AND sri.invoice_id = i.id
       AND i.user_id = v_user
       AND i.submitted_record_id = p_record_id;
  END IF;

  RETURN QUERY SELECT v_rec.record_number, v_rec.expenses_locked;
END;
$fn$;

-- ── 8. Mark a claim paid ──────────────────────────────────────────────────
-- The same close-out as confirm_deposit_match, for a claim the matcher did not
-- (or could not) pair with a deposit: either a deposit the caller names, or no
-- deposit at all (history from before the bank was connected).
CREATE OR REPLACE FUNCTION public.mcp_mark_claim_paid(
  p_record_id      UUID,
  p_transaction_id UUID DEFAULT NULL,
  p_paid_at        TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (
  record_number   TEXT,
  expenses_closed INTEGER,
  amount_applied  NUMERIC,
  deposit_amount  NUMERIC,
  difference      NUMERIC
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user    UUID := public.mcp_require_writer();
  v_rec     RECORD;
  v_deposit NUMERIC;
  v_paid_at TIMESTAMPTZ;
  v_closed  INTEGER;
  v_applied NUMERIC;
BEGIN
  SELECT sr.id, sr.status, sr.purpose, sr.record_number, sr.total_amount
    INTO v_rec
    FROM substantiation_records sr
   WHERE sr.id = p_record_id AND sr.user_id = v_user
   FOR UPDATE;
  IF v_rec.id IS NULL THEN
    RAISE EXCEPTION 'MCP_NOT_FOUND: no claim with that id';
  END IF;
  IF v_rec.purpose <> 'claim' THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: % is a record, not a claim', v_rec.record_number;
  END IF;
  IF v_rec.status <> 'sent' THEN
    RAISE EXCEPTION 'MCP_WRONG_STATUS: % is % -- only a sent claim can be marked paid',
      v_rec.record_number, v_rec.status;
  END IF;

  IF p_transaction_id IS NOT NULL THEN
    SELECT ABS(t.signed_amount), t.transaction_date::TIMESTAMPTZ
      INTO v_deposit, v_paid_at
      FROM transactions t
     WHERE t.id = p_transaction_id
       AND t.user_id = v_user
       AND t.signed_amount < 0;
    IF v_deposit IS NULL THEN
      RAISE EXCEPTION 'MCP_NOT_FOUND: no incoming deposit with that id';
    END IF;
    IF EXISTS (
      SELECT 1 FROM substantiation_records sr
       WHERE sr.user_id = v_user
         AND sr.reimbursed_transaction_id = p_transaction_id
         AND sr.id <> p_record_id
    ) THEN
      RAISE EXCEPTION 'MCP_DEPOSIT_USED: that deposit already paid another claim';
    END IF;
  END IF;
  v_paid_at := COALESCE(p_paid_at, v_paid_at, now());
  IF v_paid_at > now() + interval '1 day' THEN
    RAISE EXCEPTION 'MCP_BAD_INPUT: paid date cannot be in the future';
  END IF;

  WITH closed AS (
    UPDATE invoices i
       SET reimbursed_amount = LEAST(
             COALESCE(i.reimbursable_amount, i.amount_paid, i.amount),
             COALESCE(i.reimbursed_amount, 0) + sri.amount_at_submission),
           claim_state   = 'reimbursed',
           reimbursed_at = v_paid_at,
           updated_at    = now()
      FROM substantiation_record_items sri
     WHERE sri.substantiation_record_id = p_record_id
       AND sri.invoice_id = i.id
       AND i.user_id = v_user
    RETURNING sri.amount_at_submission AS applied
  )
  SELECT COUNT(*)::INTEGER, COALESCE(SUM(applied), 0)
    INTO v_closed, v_applied
    FROM closed;

  UPDATE substantiation_records
     SET status                    = 'reimbursed',
         reimbursed_at             = v_paid_at,
         reimbursed_transaction_id = p_transaction_id,
         updated_at                = now()
   WHERE id = p_record_id AND user_id = v_user;

  -- Nothing can still be pending against a closed claim or a spent deposit.
  UPDATE reimbursement_match_candidates c
     SET status = 'dismissed', resolved_at = now()
   WHERE c.user_id = v_user
     AND c.status = 'pending'
     AND (c.substantiation_record_id = p_record_id
          OR (p_transaction_id IS NOT NULL AND c.transaction_id = p_transaction_id));

  RETURN QUERY SELECT v_rec.record_number, v_closed, v_applied, v_deposit,
                      CASE WHEN v_deposit IS NULL THEN NULL
                           ELSE round(v_deposit - v_rec.total_amount, 2) END;
END;
$fn$;

-- ── 9. Privileges ─────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.mcp_require_writer() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mcp_set_expense_eligibility(UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mcp_add_expense(DATE, TEXT, NUMERIC, TEXT, UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mcp_create_claim(UUID[], BOOLEAN, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mcp_mark_claim_sent(UUID, TIMESTAMPTZ) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mcp_mark_claim_paid(UUID, UUID, TIMESTAMPTZ) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.mcp_require_writer() TO authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_set_expense_eligibility(UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_add_expense(DATE, TEXT, NUMERIC, TEXT, UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_create_claim(UUID[], BOOLEAN, TEXT, TEXT, TIMESTAMPTZ, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_mark_claim_sent(UUID, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_mark_claim_paid(UUID, UUID, TIMESTAMPTZ) TO authenticated;
