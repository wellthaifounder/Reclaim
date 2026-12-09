// Order-confirmation emails (HSA source-of-truth item 2).
//
// Amazon, Walmart, Target and most pharmacies send the order in the email
// body, not as an attachment, so a forwarded order used to capture nothing.
// The inbound webhook now turns the body into plain text, reads it with the
// same Vertex prompt as a receipt (line items and per-line eligibility
// included), and looks for the bank charge it belongs to.
//
// Pure, with no imports, so the Deno tests can run it as-is.

/** Most characters of an email body sent to the model. */
export const MAX_BODY_CHARS = 40_000;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  hellip: "...",
  trade: "(TM)",
  reg: "(R)",
  copy: "(C)",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n =
        code[1] === "x" || code[1] === "X"
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000
        ? String.fromCodePoint(n)
        : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/**
 * An HTML email as readable text: one table row or block per line, cells
 * separated by " | ", no markup, no styles, no scripts, no link targets.
 * Order emails are tables of item / qty / price, so keeping rows on one line
 * keeps each price next to its item.
 */
export function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(td|th)\s*>/gi, " | ")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section|article)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((line) =>
      line
        .replace(/[ \t ]+/g, " ")
        .replace(/(\s*\|\s*)+/g, " | ")
        .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
        .trim(),
    )
    .filter((line) => line !== "")
    .join("\n")
    .slice(0, MAX_BODY_CHARS);
}

/** The email's text: the plain-text part when it has one, else the HTML's. */
export function emailBodyText(
  text: string | null | undefined,
  html: string | null | undefined,
): string {
  const plain = (text ?? "").trim();
  if (plain.length >= 40) return plain.slice(0, MAX_BODY_CHARS);
  return html ? htmlToText(html) : plain;
}

// ── Finding the bank charge ────────────────────────────────────────────────

/** Days before the order date a charge may post (authorisation dated early). */
export const CHARGE_DAYS_BEFORE = 3;
/** Days after: Amazon and Walmart charge when the order ships. */
export const CHARGE_DAYS_AFTER = 14;

/** What a retailer's charges are called on a bank statement. */
const RETAILER_ALIASES: Record<string, string[]> = {
  amazon: ["amazon", "amzn"],
  walmart: ["walmart", "wal mart", "wm supercenter", "wm superc"],
  target: ["target"],
  cvs: ["cvs"],
  walgreens: ["walgreens"],
};

function norm(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** The words that identify this retailer on a statement. */
export function retailerNeedles(vendor: string | null): string[] {
  const v = norm(vendor);
  if (!v) return [];
  for (const [key, aliases] of Object.entries(RETAILER_ALIASES)) {
    if (v.includes(key) || aliases.some((a) => v.includes(a))) return aliases;
  }
  const first = v.split(" ").find((w) => w.length >= 4);
  return first ? [first] : [];
}

export interface ChargeCandidate {
  id: string;
  amount: number;
  /** Plaid's sign: positive = money left the account. null on older rows. */
  signed_amount: number | null;
  transaction_date: string;
  vendor: string | null;
  description: string | null;
  merchant_normalized?: string | null;
}

function daysBetween(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000,
  );
}

/**
 * The one bank charge this order was paid with, or null.
 *
 * Same amount to the cent, posted within the window around the order date,
 * money going out, and the statement names the retailer. When more than one
 * charge fits, the nearest in date wins only if it is the single nearest;
 * a tie returns null and the person links it by hand. An order Amazon split
 * into several shipments charges several smaller amounts and finds nothing
 * here -- also left to the person, rather than guessed.
 */
export function pickCharge(
  candidates: ChargeCandidate[],
  order: { amount: number; date: string; vendor: string | null },
): ChargeCandidate | null {
  const needles = retailerNeedles(order.vendor);
  if (needles.length === 0) return null;
  const cents = Math.round(order.amount * 100);
  const fits = candidates
    .filter((c) => Math.round(Number(c.amount) * 100) === cents)
    .filter((c) => c.signed_amount == null || Number(c.signed_amount) > 0)
    .map((c) => ({ c, d: daysBetween(order.date, c.transaction_date) }))
    .filter(({ d }) => d >= -CHARGE_DAYS_BEFORE && d <= CHARGE_DAYS_AFTER)
    .filter(({ c }) => {
      const hay = ` ${norm(c.vendor)} ${norm(c.description)} ${norm(c.merchant_normalized)} `;
      return needles.some((n) => hay.includes(n));
    })
    .sort((a, b) => Math.abs(a.d) - Math.abs(b.d));
  if (fits.length === 0) return null;
  if (fits.length > 1 && Math.abs(fits[0].d) === Math.abs(fits[1].d)) {
    return null;
  }
  return fits[0].c;
}
