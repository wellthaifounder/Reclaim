-- Claude connector (remote MCP endpoint) — schema support.
--
-- The `mcp` edge function lets a user connect Claude (claude.ai custom
-- connector) to their own Reclaim data over OAuth 2.1. Everything it reads
-- goes through the caller's JWT, so existing RLS policies decide visibility.
-- This migration adds the three things the endpoint needs that did not exist:
--
--   1. An audit + rate-limit ledger of tool calls (`mcp_tool_calls`).
--   2. Somewhere to keep Claude's eligibility *suggestion* on a transaction
--      without touching is_medical. Product decision 2026-12-09: Claude may
--      suggest eligible / ineligible, the suggestion lands in the review
--      queue, and only the user's own tap confirms it. Confirming creates an
--      expense (trg_transactions_confirm_medical), which is a claim against
--      the HSA — nothing an assistant should do on its own.
--   3. A per-user switch for that one write tool, default OFF. Supabase's
--      OAuth server does not support custom scopes, so the "separate scope"
--      for writes is this switch, checked again inside suggest_hsa_status.

-- ── 1. Per-user switch ────────────────────────────────────────────────────
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS assistant_suggestions_enabled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.profiles.assistant_suggestions_enabled IS
  'When true, a connected assistant (MCP connector) may call suggest_hsa_status. Read-only access does not depend on it.';

-- ── 2. Suggestion columns on transactions ─────────────────────────────────
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS assistant_suggestion TEXT
    CHECK (assistant_suggestion IN ('eligible', 'ineligible')),
  ADD COLUMN IF NOT EXISTS assistant_suggestion_note TEXT,
  ADD COLUMN IF NOT EXISTS assistant_suggested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS assistant_client_id TEXT;

COMMENT ON COLUMN public.transactions.assistant_suggestion IS
  'A connected assistant''s suggestion (eligible|ineligible). Advisory only: never sets is_medical and never creates an expense.';

-- ── 3. Tool-call ledger ───────────────────────────────────────────────────
-- Deliberately stores no tool arguments and no results: arguments carry
-- merchant names and date ranges, which in this product reveal care received.
CREATE TABLE IF NOT EXISTS public.mcp_tool_calls (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id     TEXT,
  tool          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'started'
                  CHECK (status IN ('started', 'ok', 'error', 'rate_limited', 'denied')),
  result_count  INTEGER,
  duration_ms   INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);

ALTER TABLE public.mcp_tool_calls ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own mcp tool calls" ON public.mcp_tool_calls;
CREATE POLICY "Users can view their own mcp tool calls"
  ON public.mcp_tool_calls FOR SELECT
  USING (auth.uid() = user_id);

-- No INSERT/UPDATE/DELETE policies: rows are written only through the two
-- SECURITY DEFINER functions below, so a user cannot forge or erase entries.
-- The table privileges say the same thing, in case a policy is added later.
REVOKE ALL ON public.mcp_tool_calls FROM anon, authenticated;
GRANT SELECT ON public.mcp_tool_calls TO authenticated;

CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_user_created
  ON public.mcp_tool_calls (user_id, created_at DESC);

-- Starts a tool call: enforces the rate limit and writes the ledger row.
-- Returns the new row id, or NULL when the caller is over the limit (the
-- refusal is itself logged as 'rate_limited').
--
-- Limits: 60 calls per rolling minute, 2,000 per rolling day, per user.
CREATE OR REPLACE FUNCTION public.mcp_begin_tool_call(
  p_tool      TEXT,
  p_client_id TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id   UUID := auth.uid();
  v_minute    INTEGER;
  v_day       INTEGER;
  v_id        UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_tool IS NULL OR p_tool !~ '^[a-z_]{1,64}$' THEN
    RAISE EXCEPTION 'Invalid tool name' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Serialize per user so two concurrent calls cannot both see 59.
  PERFORM pg_advisory_xact_lock(hashtext('mcp_tool_calls:' || v_user_id::text));

  -- Opportunistic retention: the ledger is for abuse review, not history.
  DELETE FROM public.mcp_tool_calls
  WHERE user_id = v_user_id
    AND created_at < now() - interval '90 days';

  SELECT
    count(*) FILTER (WHERE created_at > now() - interval '1 minute'),
    count(*)
  INTO v_minute, v_day
  FROM public.mcp_tool_calls
  WHERE user_id = v_user_id
    AND created_at > now() - interval '1 day';

  IF v_minute >= 60 OR v_day >= 2000 THEN
    INSERT INTO public.mcp_tool_calls (user_id, client_id, tool, status, finished_at)
    VALUES (v_user_id, left(p_client_id, 128), p_tool, 'rate_limited', now());
    RETURN NULL;
  END IF;

  INSERT INTO public.mcp_tool_calls (user_id, client_id, tool)
  VALUES (v_user_id, left(p_client_id, 128), p_tool)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.mcp_finish_tool_call(
  p_id           UUID,
  p_status       TEXT,
  p_result_count INTEGER,
  p_duration_ms  INTEGER
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_status NOT IN ('ok', 'error', 'denied') THEN
    RAISE EXCEPTION 'Invalid status' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.mcp_tool_calls
  SET status       = p_status,
      result_count = p_result_count,
      duration_ms  = p_duration_ms,
      finished_at  = now()
  WHERE id = p_id
    AND user_id = auth.uid()
    AND status = 'started';
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_begin_tool_call(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mcp_finish_tool_call(UUID, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcp_begin_tool_call(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_finish_tool_call(UUID, TEXT, INTEGER, INTEGER) TO authenticated;

-- ── 4. The one write: an advisory suggestion ──────────────────────────────
-- SECURITY INVOKER: runs under the caller's RLS, exactly like
-- decide_transactions. Returns a short outcome code the endpoint maps to a
-- user-readable message:
--   'suggested'        — recorded; the transaction is in the review queue
--   'disabled'         — the user has not turned the switch on
--   'not_found'        — no such transaction for this user
--   'already_decided'  — the user already ruled on it, or it is an expense
CREATE OR REPLACE FUNCTION public.suggest_hsa_status(
  p_transaction_id UUID,
  p_suggestion     TEXT,
  p_note           TEXT,
  p_client_id      TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id  UUID := auth.uid();
  v_enabled  BOOLEAN;
  v_reason   TEXT;
  v_invoice  UUID;
  v_found    BOOLEAN;
  v_note     TEXT := NULLIF(btrim(left(p_note, 500)), '');
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_suggestion NOT IN ('eligible', 'ineligible') THEN
    RAISE EXCEPTION 'Invalid suggestion' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT assistant_suggestions_enabled INTO v_enabled
  FROM public.profiles WHERE id = v_user_id;
  IF NOT COALESCE(v_enabled, false) THEN
    RETURN 'disabled';
  END IF;

  SELECT true, t.classification_reason, t.invoice_id
  INTO v_found, v_reason, v_invoice
  FROM public.transactions t
  WHERE t.id = p_transaction_id
    AND t.user_id = v_user_id;

  IF NOT COALESCE(v_found, false) THEN
    RETURN 'not_found';
  END IF;

  -- The user's own decision outranks any suggestion, and a transaction that
  -- already backs an expense has been decided by definition.
  IF v_reason = 'user' OR v_invoice IS NOT NULL THEN
    RETURN 'already_decided';
  END IF;

  UPDATE public.transactions t
  SET assistant_suggestion      = p_suggestion,
      assistant_suggestion_note = v_note,
      assistant_suggested_at    = now(),
      assistant_client_id       = left(p_client_id, 128),
      needs_review              = TRUE,
      classification_explanation = CASE p_suggestion
        WHEN 'eligible' THEN 'Claude suggests this is a healthcare expense'
        ELSE 'Claude suggests this isn''t healthcare'
      END || COALESCE(': ' || v_note, '.'),
      updated_at                = now()
  WHERE t.id = p_transaction_id
    AND t.user_id = v_user_id;

  RETURN 'suggested';
END;
$$;

REVOKE ALL ON FUNCTION public.suggest_hsa_status(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.suggest_hsa_status(UUID, TEXT, TEXT, TEXT) TO authenticated;
