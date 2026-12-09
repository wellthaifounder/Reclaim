// "Did the HSA pay for this twice?" -- pairs of expenses that look like one
// payment claimed twice (see 20261209200000_possible_double_claims.sql).
//
// Shown on the records page because that is where claims live. It never
// changes a claim: an expense inside a sent claim is part of what the
// custodian received, and only the user can find out whether they were
// actually paid twice. The card says what was seen and what to do about it,
// and lets the user record "these are two genuine expenses".

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/utils";
import { AlertTriangle, X } from "lucide-react";
import { toast } from "sonner";
import { logError } from "@/utils/errorHandler";
import { useState } from "react";

// Newer than the generated Supabase types; untyped client scoped to this file.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

type Kind =
  | "hsa_card_and_claim"
  | "same_charge_twice"
  | "bill_and_payment"
  | "about_to_double";

interface Pair {
  expense_a_id: string;
  expense_b_id: string;
  kind: Kind;
  severity: "taken_twice" | "at_risk";
  days_apart: number;
  amount: number;
  a_vendor: string;
  a_date: string;
  a_claim_state: string;
  a_record_number: string | null;
  b_vendor: string;
  b_date: string;
  b_claim_state: string;
  b_record_number: string | null;
}

const HEADLINE: Record<Kind, string> = {
  hsa_card_and_claim: "Paid with the HSA card and also claimed",
  same_charge_twice: "The same charge appears in two claims",
  bill_and_payment: "A bill and its payment may both have been claimed",
  about_to_double: "This may be claimed a second time",
};

function stateWord(claimState: string, record: string | null): string {
  switch (claimState) {
    case "not_reimbursable":
      return "paid with HSA card";
    case "reimbursed":
      return record ? `reimbursed in ${record}` : "reimbursed";
    case "locked_in_request":
      return record ? `claimed in ${record}` : "claimed";
    default:
      return "not yet claimed";
  }
}

const QUERY_KEY = ["possible-double-claims"];

export function PossibleDoubleClaims() {
  const queryClient = useQueryClient();
  const [acting, setActing] = useState<string | null>(null);

  const { data: pairs } = useQuery({
    queryKey: QUERY_KEY,
    staleTime: 5 * 60 * 1000,
    queryFn: async (): Promise<Pair[]> => {
      const { data, error } = await db.rpc("possible_double_claims");
      if (error) throw error;
      return ((data ?? []) as Pair[]).map((p) => ({
        ...p,
        amount: Number(p.amount),
      }));
    },
  });

  if (!pairs || pairs.length === 0) return null;

  const dismiss = async (p: Pair) => {
    const key = `${p.expense_a_id}:${p.expense_b_id}`;
    setActing(key);
    try {
      const { error } = await db.rpc("dismiss_possible_double_claim", {
        p_a: p.expense_a_id,
        p_b: p.expense_b_id,
      });
      if (error) throw error;
      queryClient.setQueryData<Pair[]>(QUERY_KEY, (prev) =>
        (prev ?? []).filter(
          (x) => `${x.expense_a_id}:${x.expense_b_id}` !== key,
        ),
      );
    } catch (err) {
      logError("PossibleDoubleClaims.dismiss", err);
      toast.error("Couldn't save that. Please try again.");
    } finally {
      setActing(null);
    }
  };

  return (
    <div className="space-y-2 mb-6">
      {pairs.map((p) => {
        const key = `${p.expense_a_id}:${p.expense_b_id}`;
        const takenTwice = p.severity === "taken_twice";
        return (
          <Card
            key={key}
            className={
              takenTwice
                ? "border-red-200 bg-red-50/50"
                : "border-amber-200 bg-amber-50/50"
            }
          >
            <CardContent className="p-4 space-y-2">
              <div className="flex items-start gap-3">
                <AlertTriangle
                  className={`h-4 w-4 mt-0.5 shrink-0 ${
                    takenTwice ? "text-red-700" : "text-amber-700"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{HEADLINE[p.kind]}</p>
                  <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {(
                      [
                        [
                          p.a_vendor,
                          p.a_date,
                          p.a_claim_state,
                          p.a_record_number,
                        ],
                        [
                          p.b_vendor,
                          p.b_date,
                          p.b_claim_state,
                          p.b_record_number,
                        ],
                      ] as [string, string, string, string | null][]
                    ).map(([vendor, date, state, record], i) => (
                      <li key={i} className="flex justify-between gap-3">
                        <span className="truncate">
                          {vendor} ·{" "}
                          {new Date(date + "T00:00:00").toLocaleDateString()}
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {formatCurrency(p.amount)} ·{" "}
                          {stateWord(state, record)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs">
                    {takenTwice ? (
                      <>
                        If these are the same care, the HSA paid{" "}
                        {formatCurrency(p.amount)} twice. Ask your custodian to
                        take back the extra as a mistaken distribution;
                        otherwise it counts as taxable income and may carry an
                        additional 20% tax.
                      </>
                    ) : (
                      <>
                        If these are the same care, don't claim the second one.
                      </>
                    )}
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => dismiss(p)}
                  disabled={acting === key}
                >
                  <X className="mr-1.5 h-3.5 w-3.5" />
                  These are two separate expenses
                </Button>
              </div>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
