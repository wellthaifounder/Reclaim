-- Close cross-account gaps in SECURITY DEFINER functions.
--
-- Found in the 2026-12-10 launch-readiness review. Supabase grants EXECUTE on
-- every new public function to `anon` (no sign-in) and `authenticated`, and a
-- SECURITY DEFINER function runs as its owner, bypassing row-level security.
-- So each one is only as safe as its own checks, and several had none:
--
--   * hsa_establishment_date(p_user_id)        read any user's HSA open date
--   * detect_duplicate_expenses(p_user_id)     write duplicate flags for any user
--   * relink_pending_expense(p_user_id, ...)   re-link any user's pending charge
--   * update_provider_statistics(p_provider_id) recompute any provider's stats
--
-- And the functions that DID check wrote `IF p_user_id <> auth.uid()`. For a
-- caller with no sign-in auth.uid() is NULL, `x <> NULL` is NULL, and IF NULL
-- does not fire -- so to `anon` those checks were no checks at all
-- (recompute_expense_eligibility / recompute_timing_eligibility, for one).
--
-- Fix, in two layers:
--   1. No SECURITY DEFINER function in public is callable without signing in,
--      except can_view_provider_review, which an RLS policy calls as the
--      reader. Triggers are unaffected: EXECUTE is checked when a trigger is
--      created, not each time it fires.
--   2. Signed-in callers may only name themselves. Functions the browser never
--      calls (server-only) lose `authenticated` too; the two it does call get
--      an explicit owner check. service_role (edge functions) and internal
--      callers with no JWT (role claim NULL) are unaffected.
--
-- No tables, columns or stored data change.

-- ── 1. Nothing SECURITY DEFINER for anonymous callers ───────────────────────
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig,
           -- Read BEFORE revoking: revoking from PUBLIC removes the implicit
           -- grant too, so put back exactly what each role had, no more.
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_had,
           has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_had
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prosecdef
       AND p.proname <> 'can_view_provider_review'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', r.sig);
    IF r.auth_had THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.sig);
    END IF;
    IF r.svc_had THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
    END IF;
  END LOOP;
END
$$;

-- ── 2a. Server-only functions: no browser access at all ─────────────────────
-- relink_pending_expense is called only by plaid sync (service role).
-- update_provider_statistics is only reached from triggers.
REVOKE EXECUTE ON FUNCTION public.relink_pending_expense(uuid, text, text)
  FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.update_provider_statistics(uuid)
  FROM authenticated;

-- ── 2b. Browser-callable: the caller may only name themselves ───────────────
-- auth.role() reads the request's JWT claim, which still holds inside a
-- SECURITY DEFINER body. It is NULL for internal callers (cron, migrations,
-- triggers fired with no request), which keep working.

CREATE OR REPLACE FUNCTION public.hsa_establishment_date(p_user_id uuid)
 RETURNS date
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN auth.role() IN ('authenticated', 'anon')
         AND p_user_id IS DISTINCT FROM auth.uid()
      -- Another user's date. NULL rather than an error because this is also
      -- called inside other functions' queries; those already refuse a
      -- mismatched user before reaching here.
      THEN NULL
    ELSE COALESCE(
      -- The multi-account table is authoritative where it has rows. Earliest
      -- wins: once ANY HSA existed, expenses from that day forward can be paid
      -- from HSA money, including from an account opened later. Publication
      -- 969 treats the establishment date as a property of the person, not of
      -- the particular account the money sits in.
      (
        SELECT MIN(COALESCE(a.eligibility_start_date, a.opened_date))
          FROM hsa_accounts a
         WHERE a.user_id = p_user_id
      ),
      -- Legacy single-date field, still the only source for most users.
      (SELECT p.hsa_opened_date FROM profiles p WHERE p.id = p_user_id)
    )
  END;
$function$;

CREATE OR REPLACE FUNCTION public.detect_duplicate_expenses(p_user_id uuid, p_cross_source_window_days integer DEFAULT 14, p_same_source_window_days integer DEFAULT 3, p_tolerance numeric DEFAULT 0.01)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_found INTEGER := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'detect_duplicate_expenses requires a user id';
  END IF;
  -- IS DISTINCT FROM, not <>: auth.uid() is NULL without a sign-in, and
  -- `x <> NULL` would let that through.
  IF auth.role() IN ('authenticated', 'anon')
     AND p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  INSERT INTO expense_duplicate_candidates
    (user_id, expense_a_id, expense_b_id, match_reason, confidence)
  SELECT
    p_user_id,
    a.id,
    b.id,
    CASE WHEN a.is_synced <> b.is_synced
         THEN 'manual_vs_synced'::duplicate_match_reason
         ELSE 'same_charge'::duplicate_match_reason
    END,
    -- One hand-entered record and one from the bank is a near-certain double:
    -- the bank does not invent charges, and a user does not type in an amount
    -- to the cent by coincidence. Two records from the SAME source is the
    -- ambiguous case -- two copays for two children, a repeat prescription --
    -- so it is raised at a confidence that reads as "check this", not
    -- "this is wrong".
    CASE WHEN a.is_synced <> b.is_synced THEN 90 ELSE 60 END
  FROM (
    SELECT i.id, i.date, i.vendor, i.source_transaction_id,
           COALESCE(i.amount_paid, i.amount) AS paid,
           normalize_merchant_name(i.vendor)  AS merchant,
           (i.source_plaid_transaction_id IS NOT NULL) AS is_synced
      FROM invoices i
     WHERE i.user_id = p_user_id
       -- Only money still in play. An expense already locked into a request or
       -- reimbursed is E2's territory, and merging one would corrupt the
       -- immutable snapshot a submitted request depends on.
       AND i.claim_state IN ('unclaimed', 'not_reimbursable')
  ) a
  JOIN (
    SELECT i.id, i.date, i.vendor, i.source_transaction_id,
           COALESCE(i.amount_paid, i.amount) AS paid,
           normalize_merchant_name(i.vendor)  AS merchant,
           (i.source_plaid_transaction_id IS NOT NULL) AS is_synced
      FROM invoices i
     WHERE i.user_id = p_user_id
       AND i.claim_state IN ('unclaimed', 'not_reimbursable')
  ) b
    -- Canonical ordering, which also removes the self-join's mirror half.
    ON b.id > a.id
  WHERE a.merchant IS NOT NULL
    AND a.merchant = b.merchant
    AND ABS(a.paid - b.paid) <= p_tolerance
    AND ABS(a.date - b.date) <= CASE
          WHEN a.is_synced <> b.is_synced THEN p_cross_source_window_days
          ELSE p_same_source_window_days
        END
    -- Expenses split from one transaction are deliberately several records for
    -- one payment -- a $200 charge split evenly across two family members
    -- matches every other test here exactly. Flagging a split as a duplicate
    -- would invite the user to delete work they did on purpose.
    AND NOT (a.source_transaction_id IS NOT NULL
             AND a.source_transaction_id = b.source_transaction_id)
    AND NOT EXISTS (
      SELECT 1 FROM expense_duplicate_candidates c
       WHERE c.expense_a_id = a.id AND c.expense_b_id = b.id
    )
  -- The self-join can yield the same pair more than once only if invoices had
  -- duplicate ids, which the primary key forbids; ON CONFLICT is here so a
  -- concurrent detection run from the webhook and a manual sync cannot make
  -- either of them fail.
  ON CONFLICT ON CONSTRAINT expense_duplicate_candidates_pair_unique DO NOTHING;

  GET DIAGNOSTICS v_found = ROW_COUNT;
  RETURN v_found;
END;
$function$;
