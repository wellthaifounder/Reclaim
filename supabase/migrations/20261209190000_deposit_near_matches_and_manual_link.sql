-- Deposit matching: near matches, the real sent date, and linking by hand.
--
-- Founder report 2026-12-09: an Optum deposit on 2026-08-12 ($640.64) never
-- met its claim, which was $4.98 away. The tolerance was not the reason -- it
-- already allowed 2% (here $12.81) -- but three real gaps sat behind it:
--
--   1. A claim only saw deposits from three days before it was MADE in
--      Reclaim. A claim recorded after the fact (or imported, with its true
--      sent date) could never meet a deposit that had already arrived. The
--      window now starts from the earlier of made and sent.
--   2. A single near match below the confidence bar was silently dropped. A
--      $4.98-short deposit scores 0.45 + 0.03 = 0.48 unless the custodian
--      name happens to be set, so the user saw nothing at all. Single matches
--      are now always shown, with the gap printed; only batch guesses (one
--      deposit across several claims) keep the 0.50 bar.
--   3. Nothing let the user say "this deposit paid that claim" when the
--      matcher could not. link_deposit_to_claim does, through the same
--      close-out as confirming a suggestion.
--
-- The floor of the tolerance also rises from $2 to $10 (cap $50, 2% between):
-- on a $90 claim, $2 was tighter than a typical custodian fee.
--
-- The suggestion text no longer says "short" when the deposit is larger.

CREATE OR REPLACE FUNCTION public.match_reimbursement_deposits(p_user_id uuid DEFAULT NULL::uuid, p_lookback_days integer DEFAULT 120)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
DECLARE
  v_user      UUID := COALESCE(p_user_id, auth.uid());
  v_caller    UUID := auth.uid();
  v_custodian TEXT;
  v_token     TEXT;
  v_inserted  INTEGER := 0;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'MATCH_NO_USER: no user to match deposits for';
  END IF;
  IF v_caller IS NOT NULL AND v_caller <> v_user THEN
    RAISE EXCEPTION 'MATCH_FORBIDDEN: cannot match deposits for another user'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT hsa_custodian INTO v_custodian FROM profiles WHERE id = v_user;

  v_token := NULLIF(SPLIT_PART(COALESCE(v_custodian, ''), ' ', 1), '');
  IF v_token IS NOT NULL AND LENGTH(v_token) < 5 THEN
    v_token := NULL;
  END IF;

  WITH RECURSIVE
  deposits AS MATERIALIZED (
    SELECT t.id,
           t.transaction_date,
           ABS(t.signed_amount) AS amount,
           t.transfer_kind,
           COALESCE(t.vendor, t.description) AS descriptor
      FROM transactions t
     WHERE t.user_id = v_user
       AND t.signed_amount < 0
       AND t.transaction_date >= CURRENT_DATE - p_lookback_days
       AND t.is_pending = FALSE
       AND (t.transfer_kind IS NULL
            OR t.transfer_kind NOT IN ('card_payment', 'hsa_contribution'))
       AND NOT EXISTS (
             SELECT 1 FROM substantiation_records sr
              WHERE sr.reimbursed_transaction_id = t.id)
  ),
  open_records AS MATERIALIZED (
    -- generated_at here is the claim's EFFECTIVE date: the earlier of when it
    -- was made and when it was sent. A claim recorded today for something
    -- filed in August (sent_at backdated) must still see August's deposit.
    SELECT sr.id, sr.record_number, sr.total_amount,
           LEAST(sr.generated_at, COALESCE(sr.sent_at, sr.generated_at)) AS generated_at
      FROM substantiation_records sr
     WHERE sr.user_id = v_user
       AND sr.status = 'sent'
       AND sr.purpose = 'claim'
       AND LEAST(sr.generated_at, COALESCE(sr.sent_at, sr.generated_at))
             >= now() - (p_lookback_days || ' days')::INTERVAL
       AND sr.total_amount > 0
  ),
  singles AS (
    SELECT d.id               AS txn_id,
           r.id               AS record_id,
           d.amount           AS deposit_amount,
           d.descriptor,
           d.transfer_kind,
           d.transaction_date,
           r.generated_at,
           r.total_amount,
           ABS(r.total_amount - d.amount) AS gap,
           d.amount - r.total_amount       AS signed_gap
      FROM deposits d
      JOIN open_records r
        ON d.transaction_date >= (r.generated_at::date - 3)
       AND ABS(r.total_amount - d.amount)
             <= GREATEST(10.00, LEAST(50.00, r.total_amount * 0.02))
  ),
  batchable AS MATERIALIZED (
    SELECT id, record_number, total_amount, generated_at
      FROM open_records
     ORDER BY generated_at DESC
     LIMIT 30
  ),
  grow AS (
    SELECT ARRAY[b.id] AS ids, b.id AS max_id, b.total_amount::NUMERIC AS total,
           b.generated_at AS last_generated, 1 AS n
      FROM batchable b
    UNION ALL
    SELECT g.ids || b.id, b.id, g.total + b.total_amount,
           GREATEST(g.last_generated, b.generated_at), g.n + 1
      FROM grow g
      JOIN batchable b ON b.id > g.max_id
     WHERE g.n < 3
  ),
  batches AS MATERIALIZED (
    SELECT gen_random_uuid() AS group_id,
           d.id       AS txn_id,
           g.ids,
           g.n,
           d.amount   AS deposit_amount,
           d.descriptor,
           d.transfer_kind,
           d.transaction_date,
           g.last_generated AS generated_at,
           g.total    AS total_amount,
           ABS(g.total - d.amount) AS gap,
           d.amount - g.total      AS signed_gap
      FROM deposits d
      JOIN grow g
        ON g.n >= 2
       AND d.transaction_date >= (g.last_generated::date - 3)
       AND ABS(g.total - d.amount) <= 2.00
     WHERE NOT EXISTS (SELECT 1 FROM singles s WHERE s.txn_id = d.id)
  ),
  combined AS (
    SELECT s.txn_id, s.record_id, NULL::UUID AS group_id, 1 AS n,
           s.deposit_amount, s.descriptor,
           s.transfer_kind, s.transaction_date, s.generated_at,
           s.total_amount, s.gap, s.signed_gap,
           (CASE WHEN s.gap <= 0.01 THEN 'exact'
                 WHEN s.gap <= 2.00 THEN 'rounded'
                 ELSE 'fee' END)::TEXT AS tier,
           CASE WHEN s.gap <= 0.01 THEN 0.90
                WHEN s.gap <= 2.00 THEN 0.70
                ELSE 0.45 END AS base
      FROM singles s
    UNION ALL
    SELECT b.txn_id, rid, b.group_id, b.n,
           b.deposit_amount, b.descriptor,
           b.transfer_kind, b.transaction_date, b.generated_at,
           b.total_amount, b.gap, b.signed_gap,
           'batch'::TEXT AS tier,
           CASE WHEN b.n = 2 THEN 0.55 ELSE 0.45 END AS base
      FROM batches b, UNNEST(b.ids) AS rid
  ),
  scored AS (
    SELECT c.*,
           (c.transfer_kind = 'hsa_distribution') AS sig_transfer,
           (v_token IS NOT NULL
            AND c.descriptor IS NOT NULL
            AND STRPOS(UPPER(c.descriptor), UPPER(v_token)) > 0) AS sig_custodian,
           (c.transaction_date <= (c.generated_at::date + 21)) AS sig_prompt
      FROM combined c
  ),
  final AS (
    SELECT s.*,
           LEAST(1.00,
                 s.base
                 + CASE WHEN s.sig_transfer  THEN 0.15 ELSE 0 END
                 + CASE WHEN s.sig_custodian THEN 0.12 ELSE 0 END
                 + CASE WHEN s.sig_prompt    THEN 0.03 ELSE 0 END
           ) AS confidence,
           ARRAY_REMOVE(ARRAY[
             CASE WHEN s.sig_transfer  THEN 'hsa_transfer'   END,
             CASE WHEN s.sig_custodian THEN 'custodian_name' END,
             CASE WHEN s.sig_prompt    THEN 'prompt'         END
           ], NULL) AS signals
      FROM scored s
  )
  INSERT INTO reimbursement_match_candidates
    (user_id, transaction_id, substantiation_record_id, match_amount,
     match_confidence, match_reason, status, match_group_id, amount_gap,
     match_signals)
  SELECT v_user,
         f.txn_id,
         f.record_id,
         r.total_amount,
         f.confidence,
         CASE f.tier
           WHEN 'exact' THEN
             'Exact match: the deposit equals this record''s total to the cent.'
           WHEN 'rounded' THEN
             'Within $' || TO_CHAR(f.gap, 'FM999990.00')
             || ' of this record''s total — custodians often round.'
           WHEN 'fee' THEN
             '$' || TO_CHAR(f.gap, 'FM999990.00')
             || CASE WHEN f.signed_gap < 0 THEN ' less' ELSE ' more' END
             || ' than this record''s total -- a custodian fee or a partly'
             || ' paid claim can do that. Check the amount before confirming.'
           ELSE
             'One deposit of $' || TO_CHAR(f.deposit_amount, 'FM999999990.00')
             || ' looks like ' || f.n || ' records paid together.'
         END
         || CASE WHEN f.sig_transfer
                 THEN ' The money came out of your HSA.' ELSE '' END
         || CASE WHEN f.sig_custodian
                 THEN ' The deposit is from ' || v_custodian || '.' ELSE '' END,
         'pending',
         f.group_id,
         f.gap,
         f.signals
    FROM final f
    JOIN open_records r ON r.id = f.record_id
   -- A single near match is always shown: the gap is printed on the card, so
   -- the user can judge it, and hiding it left them with an unexplained open
   -- claim. Batches (a guess about several claims at once) still need the bar.
   WHERE (f.confidence >= 0.50 OR f.tier <> 'batch')
  ON CONFLICT (transaction_id, substantiation_record_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted;
END;
$function$;
GRANT EXECUTE ON FUNCTION public.match_reimbursement_deposits(UUID, INTEGER)
  TO authenticated;

-- ── Linking a deposit by hand ─────────────────────────────────────────────
-- Records the user's choice as a candidate and confirms it, so the close-out
-- (money into the ledger, expenses reimbursed, record closed, competing
-- suggestions cleared) is confirm_deposit_match's and exists in one place.
CREATE OR REPLACE FUNCTION public.link_deposit_to_claim(
  p_record_id      UUID,
  p_transaction_id UUID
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
  v_user    UUID := auth.uid();
  v_rec     RECORD;
  v_deposit NUMERIC;
  v_cand    UUID;
  v_out     RECORD;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT sr.id, sr.status, sr.purpose, sr.record_number, sr.total_amount
    INTO v_rec
    FROM substantiation_records sr
   WHERE sr.id = p_record_id AND sr.user_id = v_user;
  IF v_rec.id IS NULL THEN
    RAISE EXCEPTION 'LINK_NOT_FOUND: that claim does not exist';
  END IF;
  IF v_rec.purpose <> 'claim' OR v_rec.status <> 'sent' THEN
    RAISE EXCEPTION 'LINK_WRONG_STATUS: only a sent claim can be paid by a deposit';
  END IF;

  SELECT ABS(t.signed_amount) INTO v_deposit
    FROM transactions t
   WHERE t.id = p_transaction_id
     AND t.user_id = v_user
     AND t.signed_amount < 0;
  IF v_deposit IS NULL THEN
    RAISE EXCEPTION 'LINK_NO_DEPOSIT: that is not an incoming deposit in your accounts';
  END IF;
  IF EXISTS (
    SELECT 1 FROM substantiation_records sr
     WHERE sr.user_id = v_user
       AND sr.reimbursed_transaction_id = p_transaction_id
  ) THEN
    RAISE EXCEPTION 'LINK_DEPOSIT_USED: that deposit already paid another claim';
  END IF;

  INSERT INTO reimbursement_match_candidates AS c
    (user_id, transaction_id, substantiation_record_id, match_amount,
     match_confidence, match_reason, status, amount_gap, match_signals)
  VALUES
    (v_user, p_transaction_id, p_record_id, v_rec.total_amount,
     1.00, 'Linked by you.', 'pending',
     ABS(v_deposit - v_rec.total_amount), ARRAY['manual'])
  ON CONFLICT (transaction_id, substantiation_record_id) DO UPDATE
     SET status = 'pending', resolved_at = NULL, match_group_id = NULL,
         match_reason = 'Linked by you.', match_signals = ARRAY['manual'],
         match_confidence = 1.00
  RETURNING c.id INTO v_cand;

  SELECT * INTO v_out FROM confirm_deposit_match(v_cand) LIMIT 1;

  RETURN QUERY SELECT v_rec.record_number, v_out.expenses_closed,
                      v_out.amount_applied, v_deposit,
                      round(v_deposit - v_rec.total_amount, 2);
END;
$fn$;

COMMENT ON FUNCTION public.link_deposit_to_claim(UUID, UUID) IS
  'The user says which deposit paid a sent claim, when the matcher did not
   suggest it. Same close-out as confirming a suggestion. Returns deposit
   minus claim, so a short payment is shown, never absorbed silently.';

REVOKE ALL ON FUNCTION public.link_deposit_to_claim(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_deposit_to_claim(UUID, UUID) TO authenticated;

-- ── Deposits a claim could be linked to ───────────────────────────────────
-- For the "Link a deposit" picker: incoming money from the last year that has
-- not already paid a claim, closest in amount first.
CREATE OR REPLACE FUNCTION public.deposits_for_claim(p_record_id UUID)
RETURNS TABLE (
  transaction_id   UUID,
  transaction_date DATE,
  descriptor       TEXT,
  amount           NUMERIC,
  difference       NUMERIC
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT t.id,
         t.transaction_date,
         COALESCE(t.vendor, t.description),
         ABS(t.signed_amount),
         round(ABS(t.signed_amount) - sr.total_amount, 2)
    FROM substantiation_records sr
    JOIN transactions t
      ON t.user_id = sr.user_id
     AND t.signed_amount < 0
     AND t.is_pending = FALSE
     AND t.transaction_date >= LEAST(sr.generated_at, COALESCE(sr.sent_at, sr.generated_at))::date - 7
     AND t.transaction_date >= CURRENT_DATE - 400
     AND (t.transfer_kind IS NULL
          OR t.transfer_kind NOT IN ('card_payment', 'hsa_contribution'))
   WHERE sr.id = p_record_id
     AND sr.user_id = auth.uid()
     AND NOT EXISTS (
           SELECT 1 FROM substantiation_records used
            WHERE used.reimbursed_transaction_id = t.id)
   ORDER BY ABS(ABS(t.signed_amount) - sr.total_amount), t.transaction_date DESC
   LIMIT 25;
$fn$;

REVOKE ALL ON FUNCTION public.deposits_for_claim(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deposits_for_claim(UUID) TO authenticated;
