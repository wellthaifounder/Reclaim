import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Resend } from "https://esm.sh/resend@2.0.0";
import { z } from "https://esm.sh/zod@3.22.4";

// Reclaim — in-app feedback ("Send feedback" in the sidebar / mobile menu).
//
// Saves the submission to public.user_feedback using the CALLER's JWT, so the
// insert goes through RLS ("Users can submit their own feedback") rather than
// the service role. Then, if FEEDBACK_NOTIFY_EMAIL is set, emails that address
// a content-free notice that feedback arrived.
//
// The message text is deliberately NOT emailed. Users describe their problem
// in their own words and those words will often contain health details; the
// text stays in the database and is read there. The notice carries only the
// category and the screen it was sent from.
//
// The notice is best-effort: a Resend failure is logged and the user still
// gets a success, because their feedback is already saved.

// ── CORS ──────────────────────────────────────────────────────────────────────
const allowedOrigins = [
  "https://reclaim.health",
  "https://www.reclaim.health",
  "https://wellth-ai.app",
  "https://www.wellth-ai.app",
  Deno.env.get("ALLOWED_ORIGIN"),
].filter(Boolean);

function getCorsHeaders(requestOrigin: string | null) {
  const origin =
    requestOrigin && allowedOrigins.includes(requestOrigin)
      ? requestOrigin
      : allowedOrigins[1];
  return {
    "Access-Control-Allow-Origin": origin as string,
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Credentials": "true",
  };
}

// ── Input schema ──────────────────────────────────────────────────────────────
const RequestSchema = z.object({
  category: z.enum(["bug", "idea", "other"]),
  message: z.string().trim().min(1).max(2000),
  // Path only. Anything that is not a plain app route is dropped rather than
  // rejected -- it is context for us, not something the user should fail on.
  page_path: z
    .string()
    .max(200)
    .regex(/^\/[A-Za-z0-9/_-]*$/)
    .optional()
    .catch(undefined),
});

// Generous for a person, low enough that a script cannot flood the table.
const MAX_PER_HOUR = 10;

const CATEGORY_LABELS: Record<string, string> = {
  bug: "Something's broken",
  idea: "Idea or request",
  other: "Other",
};

// ── Handler ───────────────────────────────────────────────────────────────────
serve(async (req) => {
  const corsHeaders = getCorsHeaders(req.headers.get("origin"));
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  if (req.method === "OPTIONS")
    return new Response(null, { headers: corsHeaders });

  // 1. Authenticate
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return json({ error: "Unauthorized" }, 401);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser(authHeader.replace("Bearer ", ""));
  if (authError || !user) return json({ error: "Unauthorized" }, 401);

  try {
    // 2. Validate input
    const body = await req.json().catch(() => null);
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) return json({ error: "Invalid request." }, 400);
    const { category, message, page_path } = parsed.data;

    // 3. Rate limit, counted from the user's own rows (RLS-scoped).
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count, error: countError } = await supabase
      .from("user_feedback")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id)
      .gte("created_at", since);
    if (countError) throw new Error(`count failed: ${countError.message}`);
    if ((count ?? 0) >= MAX_PER_HOUR) {
      return json(
        {
          error:
            "You've sent a lot of feedback in the last hour. Please try again later.",
        },
        429,
      );
    }

    // 4. Save
    const { error: insertError } = await supabase.from("user_feedback").insert({
      user_id: user.id,
      category,
      message,
      page_path: page_path ?? null,
    });
    if (insertError) throw new Error(`insert failed: ${insertError.message}`);

    // 5. Content-free notice to the team (best-effort)
    const notifyTo = Deno.env.get("FEEDBACK_NOTIFY_EMAIL");
    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (notifyTo && resendKey) {
      try {
        const resend = new Resend(resendKey);
        await resend.emails.send({
          from: "Reclaim <notifications@wellth-ai.app>",
          to: [notifyTo],
          subject: `New Reclaim feedback: ${CATEGORY_LABELS[category]}`,
          html: `
            <p>A user sent feedback (${CATEGORY_LABELS[category]})${
              page_path ? ` from <code>${page_path}</code>` : ""
            }.</p>
            <p>Read it in the Supabase dashboard, table
            <code>user_feedback</code>. The text is not included here because
            it may contain health details.</p>
          `,
        });
      } catch (notifyError) {
        console.error(
          "[submit-feedback] Notify failed:",
          notifyError instanceof Error ? notifyError.message : notifyError,
        );
      }
    }

    return json({ success: true });
  } catch (error) {
    console.error(
      "[submit-feedback] Error:",
      error instanceof Error ? error.message : error,
    );
    return json(
      { error: "An unexpected error occurred. Please try again." },
      500,
    );
  }
});
