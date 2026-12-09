// "Which deposit paid this claim?" -- for when the matcher did not suggest one.
//
// The matcher only proposes deposits within a tolerance of the claim total and
// a few months of when it was filed. Custodians sometimes pay short, late, or
// alongside something else, and a claim recorded after the fact may predate
// the matcher's window entirely. This lets the user pick the deposit
// themselves, with the difference shown next to every candidate before they
// commit: closing a claim moves money into the ledger and is not undone here.

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/utils";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { logError } from "@/utils/errorHandler";

// deposits_for_claim / link_deposit_to_claim are newer than the generated
// Supabase types; scope an untyped client to this file until they regenerate.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

export interface LinkableClaim {
  id: string;
  record_number: string;
  total_amount: number;
}

interface DepositRow {
  transaction_id: string;
  transaction_date: string;
  descriptor: string | null;
  amount: number;
  difference: number;
}

/** "$4.98 less than the claim", "$5.00 more", or "Exact". */
export function differenceLabel(difference: number): string {
  if (Math.abs(difference) < 0.005) return "Exact";
  return `${formatCurrency(Math.abs(difference))} ${
    difference < 0 ? "less" : "more"
  } than the claim`;
}

export function LinkDepositDialog({
  claim,
  onOpenChange,
  onLinked,
}: {
  claim: LinkableClaim | null;
  onOpenChange: (open: boolean) => void;
  onLinked: (claimId: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const { data: deposits, isLoading } = useQuery({
    queryKey: ["deposits-for-claim", claim?.id],
    enabled: claim !== null,
    staleTime: 5 * 60 * 1000,
    queryFn: async (): Promise<DepositRow[]> => {
      const { data, error } = await db.rpc("deposits_for_claim", {
        p_record_id: claim!.id,
      });
      if (error) throw error;
      return ((data ?? []) as DepositRow[]).map((d) => ({
        ...d,
        amount: Number(d.amount),
        difference: Number(d.difference),
      }));
    },
  });

  const close = (open: boolean) => {
    if (saving) return;
    if (!open) setSelected(null);
    onOpenChange(open);
  };

  const link = async () => {
    if (!claim || !selected) return;
    setSaving(true);
    try {
      const { data, error } = await db.rpc("link_deposit_to_claim", {
        p_record_id: claim.id,
        p_transaction_id: selected,
      });
      if (error) throw error;
      const row = (Array.isArray(data) ? data[0] : data) as {
        difference: number;
      } | null;
      const diff = Number(row?.difference ?? 0);
      toast.success(
        Math.abs(diff) < 0.005
          ? `${claim.record_number} closed as paid.`
          : `${claim.record_number} closed as paid. The deposit was ${differenceLabel(diff)}.`,
      );
      onLinked(claim.id);
      setSelected(null);
      onOpenChange(false);
    } catch (err) {
      logError("LinkDepositDialog.link", err);
      toast.error("Couldn't link that deposit. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ResponsiveDialog open={claim !== null} onOpenChange={close}>
      <ResponsiveDialogHeader>
        <ResponsiveDialogTitle>
          Which deposit paid {claim?.record_number}?
        </ResponsiveDialogTitle>
        <ResponsiveDialogDescription>
          Claimed {claim ? formatCurrency(claim.total_amount) : ""}. Incoming
          money from around when it was sent, closest amount first.
        </ResponsiveDialogDescription>
      </ResponsiveDialogHeader>
      <ResponsiveDialogBody>
        {isLoading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : !deposits || deposits.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4">
            No incoming deposits from around then are waiting to be matched. If
            the money went to an account that isn't connected, there's nothing
            to link yet.
          </p>
        ) : (
          <ul className="space-y-2" role="radiogroup">
            {deposits.map((d) => {
              const active = selected === d.transaction_id;
              return (
                <li key={d.transaction_id}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setSelected(d.transaction_id)}
                    className={`w-full rounded-lg border p-3 text-left text-sm transition-colors ${
                      active
                        ? "border-primary bg-primary/5"
                        : "hover:bg-muted/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate">
                        {d.descriptor ?? "Deposit"}
                      </span>
                      <span className="tabular-nums font-medium">
                        {formatCurrency(d.amount)}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-3 text-xs text-muted-foreground">
                      <span>
                        {new Date(
                          d.transaction_date + "T00:00:00",
                        ).toLocaleDateString()}
                      </span>
                      <span
                        className={
                          Math.abs(d.difference) < 0.005
                            ? "text-emerald-700"
                            : "text-amber-800"
                        }
                      >
                        {differenceLabel(d.difference)}
                      </span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {selected &&
          (() => {
            const d = deposits?.find((x) => x.transaction_id === selected);
            if (!d || Math.abs(d.difference) < 0.005) return null;
            return (
              <p className="mt-3 text-xs font-medium text-amber-800">
                This closes the claim as paid even though the deposit was{" "}
                {differenceLabel(d.difference)}. Only do this if you're happy
                that settles it.
              </p>
            );
          })()}
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter>
        <Button
          variant="outline"
          onClick={() => close(false)}
          disabled={saving}
        >
          Cancel
        </Button>
        <Button onClick={link} disabled={!selected || saving}>
          {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Link and close claim
        </Button>
      </ResponsiveDialogFooter>
    </ResponsiveDialog>
  );
}
