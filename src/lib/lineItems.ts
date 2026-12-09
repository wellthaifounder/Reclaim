// Partial eligibility: one receipt, some lines HSA-eligible and some not.
//
// The scan stores each priced line in receipt_ocr_data.metadata_full
// (`line_items`) with the model's first guess -- yes, no or unsure. The
// person confirms or flips each line, and the expense is set to the eligible
// share of what was actually paid.
//
// The share is proportional: eligible lines / all lines x the amount paid.
// That carries sales tax and any order-wide discount onto the eligible lines
// in the same proportion as their prices, which is how a custodian expects a
// mixed receipt to be apportioned. An "unsure" line counts as not eligible
// until a person says otherwise: claiming too little is fixable later,
// claiming too much is a taxable distribution.

export type LineEligibility = "yes" | "no" | "unsure";

export interface PricedLine {
  description: string;
  amount: number | null;
  eligible: LineEligibility;
}

/** The priced lines kept with a scan, trusting nothing about their shape. */
export function linesOf(metadataFull: unknown): PricedLine[] {
  if (!metadataFull || typeof metadataFull !== "object") return [];
  const raw = (metadataFull as { line_items?: unknown }).line_items;
  if (!Array.isArray(raw)) return [];
  const lines: PricedLine[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.description !== "string" || e.description.trim() === "")
      continue;
    lines.push({
      description: e.description.trim(),
      amount:
        typeof e.amount === "number" && Number.isFinite(e.amount)
          ? e.amount
          : null,
      eligible:
        e.eligible === "yes" || e.eligible === "no" ? e.eligible : "unsure",
    });
  }
  return lines;
}

/**
 * Whether a receipt is worth splitting: every line has a price, and the lines
 * are not all one way. A receipt that is all eligible or all not needs no
 * per-line choice -- the expense-level check already covers it.
 */
export function isMixed(lines: PricedLine[]): boolean {
  if (lines.length < 2 || lines.some((l) => l.amount == null)) return false;
  const yes = lines.some((l) => l.eligible === "yes");
  const other = lines.some((l) => l.eligible !== "yes");
  return yes && other;
}

const cents = (n: number) => Math.round(n * 100);

export interface EligibleShare {
  /** Sum of the eligible lines' printed prices. */
  eligibleLines: number;
  /** Sum of every line's printed price. */
  allLines: number;
  /** The eligible share of what was paid, to the cent. null when it can't be
   *  worked out (a line has no price, or the lines net to nothing). */
  share: number | null;
}

export function eligibleShare(
  lines: PricedLine[],
  paid: number,
): EligibleShare {
  const eligibleCents = lines
    .filter((l) => l.eligible === "yes")
    .reduce((s, l) => s + cents(l.amount ?? 0), 0);
  const allCents = lines.reduce((s, l) => s + cents(l.amount ?? 0), 0);
  const priced = lines.every((l) => l.amount != null);
  let share: number | null = null;
  if (priced && allCents > 0 && Number.isFinite(paid) && paid > 0) {
    const raw = Math.round((cents(paid) * eligibleCents) / allCents);
    // Never more than was paid, never less than nothing (a coupon marked
    // eligible on its own cannot make the share negative).
    share = Math.min(cents(paid), Math.max(0, raw)) / 100;
  }
  return {
    eligibleLines: eligibleCents / 100,
    allLines: allCents / 100,
    share,
  };
}

/** What to write into the expense's notes so the split can be audited. */
export function splitNote(lines: PricedLine[], share: number): string {
  const kept = lines
    .filter((l) => l.eligible === "yes")
    .map((l) => l.description);
  return `Eligible items only ($${share.toFixed(2)}): ${kept.join(", ")}`;
}
