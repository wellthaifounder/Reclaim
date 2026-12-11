// Single source of truth for every price the app DISPLAYS.
//
// Every screen that shows a plan price (the public pricing page, the Settings
// subscription card, the upgrade prompt) reads from here. Docs point here
// instead of repeating numbers, so there is exactly one place to edit.
//
// What a customer is actually CHARGED is the Stripe Price object referenced
// by `TIER_PRICES` in supabase/functions/create-checkout/index.ts. The two
// must be changed together:
//   1. Create the new Price in the Stripe dashboard.
//   2. Put its id in create-checkout's TIER_PRICES.
//   3. Update `amount` / `interval` below.
//
// `interval: "once"` (a one-time purchase) is representable here for display,
// but checkout currently creates a recurring subscription and
// check-subscription only recognises active subscriptions. Selling a one-time
// price needs both of those changed first.

export type PaidTier = "plus" | "premium";
export type BillingInterval = "month" | "year" | "once";

export interface TierPrice {
  name: string;
  /** Whole dollars or dollars-and-cents, e.g. 19 or 9.99. */
  amount: number;
  interval: BillingInterval;
}

export const TIER_PRICING: Record<PaidTier, TierPrice> = {
  plus: { name: "Plus", amount: 19, interval: "month" },
  premium: { name: "Premium", amount: 49, interval: "month" },
};

export function formatAmount(amount: number): string {
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

/** Long form for the period, e.g. "per month", "per year", "one-time". */
export function periodLabel(interval: BillingInterval): string {
  return interval === "once" ? "one-time" : `per ${interval}`;
}

/** Compact price, e.g. "$19/month", "$39/year", "$79 one-time". */
export function formatTierPrice(tier: PaidTier): string {
  const { amount, interval } = TIER_PRICING[tier];
  const price = formatAmount(amount);
  return interval === "once" ? `${price} one-time` : `${price}/${interval}`;
}

// ── Free beta ────────────────────────────────────────────────────────────────
//
// While FREE_BETA is true, Reclaim is free for everyone and sells nothing: the
// pricing page shows one "free during beta" card, Settings explains the beta
// instead of offering plans, and no screen starts a checkout.
//
// Why (decided 2026-12-11): the paid plans advertised features that were never
// built (Premium's "priority support (1hr response)", a 14-day trial checkout
// never created, a 50-expense limit nothing enforced) and unlocked nothing for
// the people who paid. Launching with those claims on the page is a deceptive
// advertising risk. Paid plans return with Batch 6 of docs/V1_LAUNCH_PLAN.md;
// flip this to false only when every claim on the paid cards is true.
//
// Anyone already subscribed keeps "Manage billing" in Settings, so an existing
// subscription can always be cancelled.
export const FREE_BETA = true;

/**
 * What the beta includes -- every line must describe something a user can do
 * in the app today. Shown on the pricing page.
 */
export const BETA_INCLUDED: readonly string[] = [
  "Connect your bank to find past medical spending (up to two years, depending on your bank)",
  "Receipt and bill reading",
  "An IRS Publication 502 eligibility check on each expense",
  "Claim packets for your HSA: PDF, spreadsheet and receipts",
  "Mileage to medical care",
  "A warning before you claim the same expense twice",
  "Connect Claude to read and update your expenses",
];
