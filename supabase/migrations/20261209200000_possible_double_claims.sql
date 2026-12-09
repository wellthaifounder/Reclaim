-- Double-claim check: expenses that look like the same money taken from the
-- HSA twice.
--
-- Founder request 2026-12-09, after importing prior years: flag expenses that
-- look claimed twice -- a visit's bill and the later payment for the same
-- visit, or something paid with the HSA card and then also reimbursed.
--
-- Why not extend detect_duplicate_expenses: that detector deliberately looks
-- only at money still in play (unclaimed), because its answer is "merge these
-- two records", and merging an expense inside a sent claim would corrupt the
-- snapshot the custodian received. Here the answer is different -- "check
-- whether you were paid twice" -- and the expenses of interest are precisely
-- the claimed ones. So this is a read-only check, computed on demand, plus a
-- place to record "these are genuinely two expenses".
--
-- What counts as a pair: same provider (normalized name equal, or one a
-- prefix of the other -- "dr lee dental" vs "dr lee dental pc"), the same
-- amount to the cent, dated within 90 days, not two halves of one split
-- charge, and at least one of them already reimbursed or in a sent claim
-- (or paid with the HSA card while the other is still claimable).
--
--   hsa_card_and_claim  one was paid with the HSA card, the other is claimed
--                       or about to be. The HSA already paid once.
--   same_charge_twice   both claimed, within 14 days of each other.
--   bill_and_payment    both claimed, 15-90 days apart: typically the
--                       provider's bill and the card payment for it.
--   about_to_double     one claimed, the other eligible and not yet claimed.
--
-- severity 'taken_twice' means both have already left the HSA; 'at_risk'
-- means the second has not yet.

CREATE TABLE IF NOT EXISTS public.double_claim_dismissals (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expense_a_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  expense_b_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT double_claim_dismissals_ordered CHECK (expense_a_id < expense_b_id),
  CONSTRAINT double_claim_dismissals_pair_unique UNIQUE (expense_a_id, expense_b_id)
);

ALTER TABLE public.double_claim_dismissals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own double claim dismissals" ON public.double_claim_dismissals;
CREATE POLICY "Users can view their own double claim dismissals"
  ON public.double_claim_dismissals FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own double claim dismissals" ON public.double_claim_dismissals;
CREATE POLICY "Users can delete their own double claim dismissals"
  ON public.double_claim_dismissals FOR DELETE
  USING (auth.uid() = user_id);

-- Inserts go through dismiss_possible_double_claim, which checks that both
-- expenses are the caller's; RLS alone checks only the user_id column.
REVOKE INSERT, UPDATE ON public.double_claim_dismissals FROM anon, authenticated;

COMMENT ON TABLE public.double_claim_dismissals IS
  'Pairs the user has checked and said are two genuine expenses, not one claimed twice. Hides them from possible_double_claims().';

CREATE OR REPLACE FUNCTION public.possible_double_claims()
RETURNS TABLE (
  expense_a_id    UUID,
  expense_b_id    UUID,
  kind            TEXT,
  severity        TEXT,
  days_apart      INTEGER,
  amount          NUMERIC,
  a_vendor        TEXT,
  a_date          DATE,
  a_claim_state   TEXT,
  a_record_number TEXT,
  b_vendor        TEXT,
  b_date          DATE,
  b_claim_state   TEXT,
  b_record_number TEXT
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
  WITH e AS (
    SELECT i.id,
           i.vendor,
           COALESCE(i.service_date, i.date) AS d,
           COALESCE(i.amount_paid, i.amount) AS paid,
           i.claim_state::TEXT AS cs,
           i.source_transaction_id,
           normalize_merchant_name(i.vendor) AS merchant,
           sr.record_number,
           -- Money that has left, or is committed to leave, the HSA.
           (i.claim_state IN ('locked_in_request', 'reimbursed')) AS claimed,
           (i.claim_state = 'not_reimbursable') AS hsa_card,
           (i.claim_state = 'unclaimed' AND i.eligibility_state = 'eligible') AS claimable
      FROM invoices i
      LEFT JOIN substantiation_records sr ON sr.id = i.submitted_record_id
     WHERE i.user_id = auth.uid()
       AND i.claim_state IN ('locked_in_request', 'reimbursed', 'not_reimbursable', 'unclaimed')
  ),
  pairs AS (
    SELECT a.*, b.id AS b_id, b.vendor AS b_vendor, b.d AS b_d, b.cs AS b_cs,
           b.record_number AS b_record_number,
           b.claimed AS b_claimed, b.hsa_card AS b_hsa_card, b.claimable AS b_claimable,
           ABS(a.d - b.d) AS gap
      FROM e a
      JOIN e b
        ON b.id > a.id
       AND ABS(a.paid - b.paid) <= 0.01
       AND ABS(a.d - b.d) <= 90
       AND a.merchant IS NOT NULL AND b.merchant IS NOT NULL
       AND (a.merchant = b.merchant
            OR (LENGTH(a.merchant) >= 5 AND LENGTH(b.merchant) >= 5
                AND (STARTS_WITH(a.merchant, b.merchant)
                     OR STARTS_WITH(b.merchant, a.merchant))))
       -- Two halves of one split charge are two expenses on purpose.
       AND NOT (a.source_transaction_id IS NOT NULL
                AND a.source_transaction_id = b.source_transaction_id)
  )
  SELECT p.id, p.b_id,
         CASE
           WHEN p.hsa_card OR p.b_hsa_card THEN 'hsa_card_and_claim'
           WHEN p.claimed AND p.b_claimed AND p.gap <= 14 THEN 'same_charge_twice'
           WHEN p.claimed AND p.b_claimed THEN 'bill_and_payment'
           ELSE 'about_to_double'
         END,
         CASE
           WHEN (p.claimed OR p.hsa_card) AND (p.b_claimed OR p.b_hsa_card)
             THEN 'taken_twice'
           ELSE 'at_risk'
         END,
         p.gap,
         round(p.paid, 2),
         p.vendor, p.d, p.cs, p.record_number,
         p.b_vendor, p.b_d, p.b_cs, p.b_record_number
    FROM pairs p
   WHERE
     -- At least one reimbursement claim is involved: two HSA-card swipes of
     -- the same amount are two purchases, not a double claim.
     (p.claimed OR p.b_claimed
      OR (p.hsa_card AND p.b_claimable) OR (p.b_hsa_card AND p.claimable))
     -- ...and the other side has either left the HSA or is about to.
     AND (p.claimed OR p.hsa_card OR p.claimable)
     AND (p.b_claimed OR p.b_hsa_card OR p.b_claimable)
     AND NOT EXISTS (
       SELECT 1 FROM double_claim_dismissals x
        WHERE x.expense_a_id = p.id AND x.expense_b_id = p.b_id)
   ORDER BY 4 DESC, p.d DESC
   LIMIT 200;
$fn$;

COMMENT ON FUNCTION public.possible_double_claims() IS
  'Pairs of the caller''s expenses that look like one payment taken from the HSA twice (or about to be). Read-only; see the migration header for the rules.';

GRANT EXECUTE ON FUNCTION public.possible_double_claims() TO authenticated;

CREATE OR REPLACE FUNCTION public.dismiss_possible_double_claim(p_a UUID, p_b UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_user UUID := auth.uid();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_a = p_b OR (SELECT COUNT(*) FROM invoices
                    WHERE id IN (p_a, p_b) AND user_id = v_user) <> 2 THEN
    RAISE EXCEPTION 'DISMISS_NOT_FOUND: those expenses are not yours';
  END IF;
  INSERT INTO double_claim_dismissals (user_id, expense_a_id, expense_b_id)
  VALUES (v_user, LEAST(p_a, p_b), GREATEST(p_a, p_b))
  ON CONFLICT ON CONSTRAINT double_claim_dismissals_pair_unique DO NOTHING;
END;
$fn$;

REVOKE ALL ON FUNCTION public.dismiss_possible_double_claim(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dismiss_possible_double_claim(UUID, UUID) TO authenticated;
