import { test } from "node:test";
import assert from "node:assert/strict";
import { formatAmount, periodLabel } from "./pricing.ts";

test("formatAmount drops cents only for whole dollars", () => {
  assert.equal(formatAmount(19), "$19");
  assert.equal(formatAmount(9.99), "$9.99");
  assert.equal(formatAmount(39.5), "$39.50");
});

test("periodLabel covers recurring and one-time", () => {
  assert.equal(periodLabel("month"), "per month");
  assert.equal(periodLabel("year"), "per year");
  assert.equal(periodLabel("once"), "one-time");
});
