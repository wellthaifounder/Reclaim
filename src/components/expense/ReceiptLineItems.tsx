// Partial eligibility on one receipt (HSA source-of-truth item 3).
//
// A mixed receipt -- ibuprofen and groceries on one slip -- shows each priced
// line with a checkbox. The scan's first guess ticks the eligible ones; the
// person confirms or flips them, and "Claim only these" sets the expense's
// claim amount (invoices.reimbursable_amount, the same field the "Claiming"
// box edits) to the eligible share of what was paid. The bank amount stays
// untouched: the person did pay the full total.
//
// Flips are written back to the scan (receipt_ocr_data.metadata_full) so the
// choice survives a reload and Claude sees the same answer through MCP.

import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { logError } from "@/utils/errorHandler";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { formatCurrency } from "@/lib/utils";
import { eligibleShare, splitNote, type PricedLine } from "@/lib/lineItems";

interface Props {
  expenseId: string;
  receiptId: string;
  lines: PricedLine[];
  /** The receipt total as read; falls back to the sum of the lines. */
  receiptTotal: number | null;
}

const NOTE_PREFIX = "Eligible items only (";

export function ReceiptLineItems({
  expenseId,
  receiptId,
  lines: initial,
  receiptTotal,
}: Props) {
  const queryClient = useQueryClient();
  const [lines, setLines] = useState<PricedLine[]>(initial);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const { data: expense } = useQuery({
    queryKey: ["line-split-expense", expenseId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("invoices")
        .select("amount, amount_paid, reimbursable_amount, claim_state, notes")
        .eq("id", expenseId)
        .single();
      if (error) throw error;
      return data;
    },
    staleTime: 5 * 60 * 1000,
  });

  const paid = expense ? Number(expense.amount_paid ?? expense.amount) : null;
  const result = useMemo(() => {
    const allLines = lines.reduce((s, l) => s + (l.amount ?? 0), 0);
    return eligibleShare(lines, receiptTotal ?? allLines);
  }, [lines, receiptTotal]);
  // Never more than this expense paid (a receipt can cover more than one
  // expense when the bank charge was split).
  const share =
    result.share != null && paid != null
      ? Math.min(result.share, paid)
      : result.share;

  const locked = expense != null && expense.claim_state !== "unclaimed";
  const current =
    expense?.reimbursable_amount != null
      ? Number(expense.reimbursable_amount)
      : null;
  const alreadyApplied =
    share != null && current != null && Math.abs(current - share) < 0.005;

  const toggle = (i: number, checked: boolean) =>
    setLines((prev) =>
      prev.map((l, j) =>
        j === i ? { ...l, eligible: checked ? "yes" : "no" } : l,
      ),
    );

  const apply = async () => {
    if (share == null || !expense) return;
    setSaving(true);
    try {
      const { error: scanErr } = await supabase
        .from("receipt_ocr_data")
        .update({ metadata_full: { line_items: lines } as unknown as Json })
        .eq("receipt_id", receiptId);
      if (scanErr) throw scanErr;

      // Replace an earlier split line in the notes rather than stacking them.
      const others = (expense.notes ?? "")
        .split("\n")
        .filter((l) => !l.startsWith(NOTE_PREFIX))
        .join("\n")
        .trim();
      const note = splitNote(lines, share);
      const { error } = await supabase
        .from("invoices")
        .update({
          reimbursable_amount: share,
          notes: others ? `${others}\n${note}` : note,
        })
        .eq("id", expenseId);
      if (error) throw error;

      toast.success(`Claiming ${formatCurrency(share)} of this receipt.`);
      for (const key of [
        ["line-split-expense", expenseId],
        ["substantiate-receipts", expenseId],
        ["receipts", expenseId],
        ["substantiate-expense"],
        ["bill", expenseId],
        ["bills"],
        ["invoices"],
        ["substantiate-queue"],
        ["all-expenses"],
      ]) {
        queryClient.invalidateQueries({ queryKey: key });
      }
    } catch (e) {
      logError("Saving the eligible items failed", e);
      toast.error("Couldn't save that. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-2 rounded-md border bg-muted/30 p-2 text-xs">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full text-left font-medium underline-offset-2 hover:underline"
        aria-expanded={open}
      >
        Some items on this receipt may not be HSA-eligible
        {share != null && !alreadyApplied && (
          <span className="font-normal text-muted-foreground">
            {" "}
            · eligible share {formatCurrency(share)}
          </span>
        )}
        {alreadyApplied && (
          <span className="font-normal text-muted-foreground">
            {" "}
            · claiming eligible items only
          </span>
        )}
      </button>

      {open && (
        <div className="mt-2 space-y-2">
          <ul className="space-y-1">
            {lines.map((l, i) => (
              <li key={i} className="flex items-center gap-2">
                <Checkbox
                  id={`line-${receiptId}-${i}`}
                  checked={l.eligible === "yes"}
                  disabled={locked}
                  onCheckedChange={(c) => toggle(i, c === true)}
                />
                <label
                  htmlFor={`line-${receiptId}-${i}`}
                  className="min-w-0 flex-1 truncate"
                >
                  {l.description}
                  {l.eligible === "unsure" && (
                    <span className="text-muted-foreground">
                      {" "}
                      (depends why you bought it)
                    </span>
                  )}
                </label>
                <span className="shrink-0 tabular-nums">
                  {l.amount != null ? formatCurrency(l.amount) : "—"}
                </span>
              </li>
            ))}
          </ul>

          <p className="text-muted-foreground">
            Ticked items come to {formatCurrency(result.eligibleLines)} of{" "}
            {formatCurrency(result.allLines)} before tax. Tax and discounts are
            shared out in the same proportion
            {share != null ? `, so you'd claim ${formatCurrency(share)}` : ""}.
          </p>

          {locked ? (
            <p className="text-muted-foreground">
              This expense is already in a claim, so its amount can&rsquo;t
              change here.
            </p>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              disabled={share == null || saving || !expense}
              onClick={apply}
            >
              {share == null
                ? "Can't work out the share"
                : `Claim only these (${formatCurrency(share)})`}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
