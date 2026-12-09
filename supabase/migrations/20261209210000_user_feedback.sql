-- In-app feedback: the "Send feedback" button in the signed-in app.
--
-- Founder request 2026-12-09: a persistent way for users to tell us what is
-- broken or missing, from any screen.
--
-- Why a table and not just an email: people will describe their problem in
-- their own words, and those words will often be health details ("my
-- physical therapy bill didn't import"). The text stays here, behind RLS,
-- and the submit-feedback edge function only sends the founder a content-free
-- "new feedback arrived" notice. Read submissions in the Supabase dashboard.
--
-- Users can add and read back their own rows; there is no UPDATE or DELETE
-- policy, so a submission cannot be rewritten after the fact. Deleting the
-- account removes their feedback with it (ON DELETE CASCADE).

CREATE TABLE IF NOT EXISTS public.user_feedback (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  category    TEXT NOT NULL CHECK (category IN ('bug', 'idea', 'other')),
  message     TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  -- The route the user was on when they opened the form (path only, no query
  -- string), so "this button does nothing" can be traced to a screen.
  page_path   TEXT CHECK (page_path IS NULL OR char_length(page_path) <= 200),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.user_feedback ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS user_feedback_user_created_idx
  ON public.user_feedback (user_id, created_at DESC);

DROP POLICY IF EXISTS "Users can submit their own feedback" ON public.user_feedback;
CREATE POLICY "Users can submit their own feedback"
  ON public.user_feedback
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can view their own feedback" ON public.user_feedback;
CREATE POLICY "Users can view their own feedback"
  ON public.user_feedback
  FOR SELECT
  USING (auth.uid() = user_id);
