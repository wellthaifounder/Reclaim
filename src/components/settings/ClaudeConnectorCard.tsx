// Claude connector settings: the URL to paste into Claude, the switch that
// lets Claude leave eligibility suggestions, and the list of apps the user
// has approved (with a way to disconnect each one).
//
// Reading is all a connected app can do unless the switch is on, and even
// then it can only *suggest*: suggestions land in the review queue and the
// user's own tap is what files an expense (founder decision 2026-12-09).

import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Bot, Copy, Unplug } from "lucide-react";
import { toast } from "sonner";
import { logError } from "@/utils/errorHandler";
import { listGrants, revokeGrant, type OAuthGrant } from "@/lib/oauthConsent";

export const MCP_ENDPOINT = `${
  import.meta.env.VITE_SUPABASE_URL || "https://placeholder.supabase.co"
}/functions/v1/mcp`;

// The new profile column isn't in the generated Supabase types yet; scope an
// untyped client to this card so the build stays green until types regenerate.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

export function ClaudeConnectorCard() {
  const [loading, setLoading] = useState(true);
  const [suggestions, setSuggestions] = useState(false);
  const [busy, setBusy] = useState(false);
  const [grants, setGrants] = useState<OAuthGrant[]>([]);

  useEffect(() => {
    void load();
  }, []);

  const load = async () => {
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;
      const { data } = await db
        .from("profiles")
        .select("assistant_suggestions_enabled")
        .eq("id", user.id)
        .single();
      setSuggestions(Boolean(data?.assistant_suggestions_enabled));
    } catch (error) {
      logError("Error loading connector settings", error);
    } finally {
      setLoading(false);
    }
    try {
      setGrants(await listGrants());
    } catch (error) {
      // The OAuth server may not be switched on yet; the card still works.
      logError("Error loading connected apps", error);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(MCP_ENDPOINT);
      toast.success("Connector URL copied");
    } catch {
      toast.error("Couldn't copy — select and copy manually");
    }
  };

  const handleToggle = async (next: boolean) => {
    setBusy(true);
    const prev = suggestions;
    setSuggestions(next);
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("Not authenticated");
      const { error } = await db
        .from("profiles")
        .update({ assistant_suggestions_enabled: next })
        .eq("id", user.id);
      if (error) throw error;
      toast.success(
        next
          ? "Claude can now leave suggestions in your review queue"
          : "Claude can only read your data now",
      );
    } catch (error) {
      setSuggestions(prev);
      logError("Error updating connector setting", error);
      toast.error("Failed to update setting");
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (grant: OAuthGrant) => {
    setBusy(true);
    try {
      await revokeGrant(grant.client.id);
      setGrants((gs) => gs.filter((g) => g.client.id !== grant.client.id));
      toast.success(`${grant.client.name || "App"} disconnected`);
    } catch (error) {
      logError("Error revoking connected app", error);
      toast.error("Couldn't disconnect. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bot className="h-5 w-5" />
          Claude Connector
        </CardTitle>
        <CardDescription>
          Let Claude read your transactions and help you spot HSA-eligible
          spending. Claude sees transactions, account names with the last 4
          digits, and receipt line items. It never sees your bank login, full
          account numbers, or patient names.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="mcp-url">Connector URL</Label>
          <div className="flex gap-2">
            <Input
              id="mcp-url"
              value={MCP_ENDPOINT}
              readOnly
              className="bg-muted font-mono text-sm"
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={handleCopy}
              aria-label="Copy connector URL"
            >
              <Copy className="h-4 w-4" />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            In Claude, open Customize → Connectors → Add custom connector, paste
            this URL, then sign in to Reclaim when asked.
          </p>
        </div>

        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <div>
            <p className="text-sm font-medium">
              Let Claude suggest HSA decisions
            </p>
            <p className="text-xs text-muted-foreground">
              Claude's suggestions wait in your review queue. Nothing is filed
              until you confirm it.
            </p>
          </div>
          <Switch
            checked={suggestions}
            onCheckedChange={handleToggle}
            disabled={loading || busy}
            aria-label="Let Claude suggest HSA decisions"
          />
        </div>

        {grants.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm font-medium">Connected apps</p>
            {grants.map((g) => (
              <div
                key={g.client.id}
                className="flex items-center justify-between gap-4 rounded-lg border p-3"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm">
                    {g.client.name || "Unnamed app"}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Connected {new Date(g.granted_at).toLocaleDateString()}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleRevoke(g)}
                  disabled={busy}
                >
                  <Unplug className="h-4 w-4 mr-2" />
                  Disconnect
                </Button>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
