import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  type ChargeCandidate,
  emailBodyText,
  htmlToText,
  pickCharge,
  retailerNeedles,
} from "./orderEmail.ts";

Deno.test("htmlToText keeps each table row on one line", () => {
  const html = `<html><head><style>td{color:red}</style></head><body>
    <!-- tracking --><script>alert(1)</script>
    <p>Thanks for your order&nbsp;&amp; welcome</p>
    <table><tr><td>Advil 200mg</td><td>1</td><td>&#36;9.99</td></tr>
    <tr><td><a href="https://x.example/track">Paper towels</a></td><td>2</td><td>$12.50</td></tr></table>
    Total:<br>$22.49</body></html>`;
  assertEquals(
    htmlToText(html),
    [
      "Thanks for your order & welcome",
      "Advil 200mg | 1 | $9.99",
      "Paper towels | 2 | $12.50",
      "Total:",
      "$22.49",
    ].join("\n"),
  );
});

Deno.test("emailBodyText prefers a real plain-text part", () => {
  const plain =
    "Order #123: Advil 200mg $9.99, Paper towels $12.50, total $22.49";
  assertEquals(emailBodyText(plain, "<p>ignored</p>"), plain);
  assertEquals(emailBodyText("", "<p>Advil</p>"), "Advil");
  assertEquals(emailBodyText(null, null), "");
});

Deno.test("retailer needles: known aliases, else the first real word", () => {
  assertEquals(retailerNeedles("Amazon.com"), ["amazon", "amzn"]);
  assertEquals(retailerNeedles("Walmart"), [
    "walmart",
    "wal mart",
    "wm supercenter",
    "wm superc",
  ]);
  assertEquals(retailerNeedles("Hims & Hers"), ["hims"]);
  assertEquals(retailerNeedles(null), []);
});

const base: ChargeCandidate = {
  id: "t1",
  amount: 22.49,
  signed_amount: 22.49,
  transaction_date: "2026-11-03",
  vendor: "Amazon",
  description: "AMZN Mktp US*2K4",
};
const order = { amount: 22.49, date: "2026-11-01", vendor: "Amazon.com" };

Deno.test("pickCharge finds the matching charge", () => {
  assertEquals(pickCharge([base], order)?.id, "t1");
});

Deno.test(
  "pickCharge refuses other amounts, refunds, other stores and stale dates",
  () => {
    assertEquals(pickCharge([{ ...base, amount: 22.5 }], order), null);
    assertEquals(pickCharge([{ ...base, signed_amount: -22.49 }], order), null);
    assertEquals(
      pickCharge(
        [{ ...base, vendor: "Kroger", description: "KROGER #12" }],
        order,
      ),
      null,
    );
    assertEquals(
      pickCharge([{ ...base, transaction_date: "2026-12-01" }], order),
      null,
    );
    assertEquals(
      pickCharge([{ ...base, transaction_date: "2026-10-27" }], order),
      null,
    );
    assertEquals(pickCharge([base], { ...order, vendor: null }), null);
  },
);

Deno.test("pickCharge takes the single nearest, and gives up on a tie", () => {
  const near = { ...base, id: "near", transaction_date: "2026-11-02" };
  const far = { ...base, id: "far", transaction_date: "2026-11-09" };
  assertEquals(pickCharge([far, near], order)?.id, "near");
  const twin = { ...base, id: "twin", transaction_date: "2026-10-31" };
  assertEquals(pickCharge([near, twin], order), null);
});
