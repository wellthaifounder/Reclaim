// Run with `npm test` (node --test). Partial eligibility (item 3).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  eligibleShare,
  isMixed,
  linesOf,
  splitNote,
  type PricedLine,
} from "./lineItems.ts";

const walgreens: PricedLine[] = [
  { description: "Ibuprofen 200mg", amount: 9.99, eligible: "yes" },
  { description: "Bandages", amount: 5.01, eligible: "yes" },
  { description: "Chips", amount: 3.5, eligible: "no" },
  { description: "Sunscreen", amount: 11.5, eligible: "unsure" },
];

test("linesOf reads only well-formed lines", () => {
  assert.deepEqual(linesOf(null), []);
  assert.deepEqual(linesOf({ line_items: "x" }), []);
  assert.deepEqual(
    linesOf({
      line_items: [
        { description: " Gauze ", amount: 2, eligible: "yes" },
        { description: "", amount: 1 },
        { description: "Mystery", amount: "3", eligible: "perhaps" },
      ],
    }),
    [
      { description: "Gauze", amount: 2, eligible: "yes" },
      { description: "Mystery", amount: null, eligible: "unsure" },
    ],
  );
});

test("a receipt is mixed only when priced and not all one way", () => {
  assert.equal(isMixed(walgreens), true);
  assert.equal(
    isMixed(walgreens.map((l) => ({ ...l, eligible: "yes" as const }))),
    false,
  );
  assert.equal(
    isMixed([{ ...walgreens[0] }, { ...walgreens[2], amount: null }]),
    false,
  );
  assert.equal(isMixed([walgreens[0]]), false);
});

test("the share carries tax in proportion, and unsure counts as no", () => {
  // Lines total 30.00; paid 32.40 with tax. Eligible lines 15.00 → half.
  const r = eligibleShare(walgreens, 32.4);
  assert.equal(r.eligibleLines, 15);
  assert.equal(r.allLines, 30);
  assert.equal(r.share, 16.2);
});

test("the share never exceeds what was paid or goes below zero", () => {
  const coupon: PricedLine[] = [
    { description: "Coupon", amount: -5, eligible: "yes" },
    { description: "Soda", amount: 10, eligible: "no" },
  ];
  assert.equal(eligibleShare(coupon, 5).share, 0);
  const all = walgreens.map((l) => ({ ...l, eligible: "yes" as const }));
  assert.equal(eligibleShare(all, 32.4).share, 32.4);
});

test("no share when a price is missing or nothing was paid", () => {
  assert.equal(
    eligibleShare(
      [...walgreens, { description: "?", amount: null, eligible: "no" }],
      30,
    ).share,
    null,
  );
  assert.equal(eligibleShare(walgreens, 0).share, null);
});

test("the note lists the eligible items", () => {
  assert.equal(
    splitNote(walgreens, 16.2),
    "Eligible items only ($16.20): Ibuprofen 200mg, Bandages",
  );
});
