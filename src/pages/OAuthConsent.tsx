// OAuth consent screen for the Claude connector (remote MCP endpoint).
//
// Supabase Auth's OAuth 2.1 server sends the user here with
// ?authorization_id=… when an app (Claude) asks to connect. We show who is
// asking and exactly what they will be able to see, then approve or deny.
// Supabase issues the tokens; this page only records the user's answer.
//
// The client name is chosen by whoever registered the client (dynamic
// registration is open), so a malicious app can call itself "Claude". The
// redirect host is the part that cannot lie, so it is shown alongside.

import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AuthenticatedLayout } from "@/components/AuthenticatedLayout";
import { PageHeader } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Check, Loader2, ShieldCheck, X } from "lucide-react";
import { toast } from "sonner";
import { logError } from "@/utils/errorHandler";
import {
  decideAuthorization,
  getAuthorizationDetails,
  type OAuthAuthorizationDetails,
} from "@/lib/oauthConsent";
import { isSafeRedirect, isValidAuthorizationId } from "@/lib/oauthConsentPath";

const CAN_SEE = [
  "Your transactions: date, amount, merchant, category and whether it's pending",
  "Your connected accounts: bank name, account name, type and last 4 digits",
  "Receipts linked to an expense: document type, provider, service date and the items listed",
];

const NEVER_SEES = [
  "Your bank login or full account numbers",
  "Patient names, insurance details, or the receipt files themselves",
  "Anyone else's data",
];

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export default function OAuthConsent() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const authorizationId = params.get("authorization_id");
  const [details, setDetails] = useState<OAuthAuthorizationDetails | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isValidAuthorizationId(authorizationId)) {
      setFailed(true);
      return;
    }
    getAuthorizationDetails(authorizationId)
      .then((res) => {
        if (res.kind === "redirect") {
          // Already approved earlier: hand straight back to the app.
          if (isSafeRedirect(res.redirectUrl)) {
            window.location.assign(res.redirectUrl);
          } else setFailed(true);
          return;
        }
        setDetails(res.details);
      })
      .catch((error) => {
        logError("Error loading authorization request", error);
        setFailed(true);
      });
  }, [authorizationId]);

  const decide = async (action: "approve" | "deny") => {
    if (!details) return;
    setBusy(true);
    try {
      const next = await decideAuthorization(details.authorization_id, action);
      if (isSafeRedirect(next)) {
        window.location.assign(next);
        return;
      }
      navigate("/settings#claude-connector");
    } catch (error) {
      logError("Error recording authorization decision", error);
      toast.error(
        "Something went wrong. Start the connection again from Claude.",
      );
      setBusy(false);
    }
  };

  return (
    <AuthenticatedLayout hideBottomNav>
      <div className="container mx-auto px-4 py-8 pb-24 md:pb-8 max-w-2xl">
        <div className="mb-6">
          <PageHeader
            title="Connect an app"
            description="An app is asking to read your Reclaim data."
          />
        </div>

        {failed ? (
          <Card>
            <CardHeader>
              <CardTitle>This request has expired</CardTitle>
              <CardDescription>
                Go back to the app you were connecting and start again.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : !details ? (
          <div className="flex justify-center py-16">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
          </div>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <ShieldCheck className="h-5 w-5" />
                {details.client.name || "An unnamed app"} wants access
              </CardTitle>
              <CardDescription>
                It will send you back to{" "}
                <span className="font-mono">
                  {hostOf(details.redirect_uri)}
                </span>
                . Only continue if you started this from that app.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div>
                <p className="text-sm font-medium mb-2">
                  It will be able to see
                </p>
                <ul className="space-y-2">
                  {CAN_SEE.map((item) => (
                    <li key={item} className="flex gap-2 text-sm">
                      <Check className="h-4 w-4 mt-0.5 shrink-0 text-primary" />
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <p className="text-sm font-medium mb-2">It will never see</p>
                <ul className="space-y-2">
                  {NEVER_SEES.map((item) => (
                    <li key={item} className="flex gap-2 text-sm">
                      <X className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
              <p className="text-sm text-muted-foreground">
                It can't change anything. If you switch on suggestions in
                Settings, it can leave HSA suggestions in your review queue for
                you to confirm. You can disconnect it any time in Settings →
                Banks → Claude Connector.
              </p>
              <p className="text-xs text-muted-foreground">
                Signed in as {details.user.email}
              </p>
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button
                  variant="outline"
                  onClick={() => decide("deny")}
                  disabled={busy}
                >
                  Deny
                </Button>
                <Button onClick={() => decide("approve")} disabled={busy}>
                  {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                  Allow access
                </Button>
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </AuthenticatedLayout>
  );
}
