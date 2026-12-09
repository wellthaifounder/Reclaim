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
