const assert = require("node:assert/strict");
const test = require("node:test");
const rules = require("../src/services/returnRules");

const H = 3600 * 1000;

test("48-hour window is inclusive at the exact boundary and closed one millisecond later", () => {
  const delivered = new Date("2027-01-01T10:00:00.000Z");
  const boundary = new Date(delivered.getTime() + 48 * H);
  assert.equal(rules.withinWindow(delivered, new Date(boundary.getTime() - 1), 48), true);
  assert.equal(rules.withinWindow(delivered, boundary, 48), true);
  assert.equal(rules.withinWindow(delivered, new Date(boundary.getTime() + 1), 48), false);
  assert.equal(rules.withinWindow(null, boundary, 48), false);
  assert.equal(rules.addHours(delivered, 48).getTime(), boundary.getTime());
});

test("approval state is derived from the clock and never stops an admin acting", () => {
  const now = new Date("2027-01-02T00:00:00Z");
  const base = { status: "REQUESTED", admin_approval_deadline: new Date(now.getTime() + H) };
  assert.equal(rules.approvalState(base, now), "PENDING_APPROVAL");
  assert.equal(rules.approvalState({ ...base, admin_approval_deadline: new Date(now.getTime() - 1) }, now), "OVERDUE");
  assert.equal(rules.approvalState({ ...base, admin_approval_deadline: now }, now), "PENDING_APPROVAL");
  assert.equal(rules.approvalState({ status: "REQUESTED", admin_approval_deadline: null }, now), "PENDING_APPROVAL");
  assert.equal(rules.approvalState({ status: "APPROVED" }, now), "APPROVED");
  assert.equal(rules.approvalState({ status: "REFUNDED" }, now), "APPROVED");
  assert.equal(rules.approvalState({ status: "REJECTED" }, now), "REJECTED");
  assert.equal(rules.approvalState({ status: "CLOSED", rejection_reason: "no" }, now), "REJECTED");
});

test("discount split always adds up to the whole discount", () => {
  for (const [total, weights] of [
    [100, [100, 100, 100]],
    [1, [3, 3, 3]],
    [5001, [12345, 67890, 1, 999]],
    [99999999, [10 ** 9, 3, 7]],
  ]) {
    const parts = rules.splitProportionally(total, weights);
    assert.equal(parts.reduce((a, b) => a + b, 0n), BigInt(total));
    assert.ok(parts.every((p) => p >= 0n));
  }
  assert.deepEqual(rules.splitProportionally(0, [5, 5]), [0n, 0n]);
});

test("partial returns of one line sum to the line discount with no paise lost", () => {
  for (const [discount, qty] of [[100, 3], [1, 7], [9999, 4]]) {
    let total = 0;
    for (let prior = 0; prior < qty; prior += 1) total += rules.lineDiscountForUnits(discount, qty, prior, 1);
    assert.equal(total, discount);
    assert.equal(rules.lineDiscountForUnits(discount, qty, 0, qty), discount);
  }
});

const lines = [
  { order_item_id: "a", unit_price_paise: 50000, ordered_quantity: 2 },
  { order_item_id: "b", unit_price_paise: 25000, ordered_quantity: 2 },
];
const calc = (over) =>
  rules.computeRefund({
    orderLines: lines,
    requestItems: [{ order_item_id: "a", quantity: 1, prior_quantity: 0 }],
    orderDiscountPaise: 15000,
    category: "CUSTOMER_RETURN",
    recordedTransportPaise: null,
    ...over,
  });

test("refund arithmetic: item, discount, transport and final amount", () => {
  const customer = calc({ recordedTransportPaise: 8000 });
  assert.equal(customer.original_item_paise, 50000);
  assert.equal(customer.allocated_discount_paise, 5000);
  assert.equal(customer.transport_payer, "CUSTOMER");
  assert.equal(customer.final_refund_paise, 37000);
  assert.equal(customer.customer_transport_deduction_paise, 8000);
  const free = calc({ recordedTransportPaise: 0 });
  assert.equal(free.final_refund_paise, 45000);
  const huge = calc({ recordedTransportPaise: 10 ** 7 });
  assert.equal(huge.final_refund_paise, 0);
  assert.equal(huge.customer_transport_deduction_paise, 45000);
});

test("a customer return is never calculated until its transport charge is recorded", () => {
  const result = calc({});
  assert.equal(result.status, "TRANSPORT_CHARGE_REQUIRED");
  assert.equal(result.final_refund_paise, null);
  assert.equal(calc({ recordedTransportPaise: undefined }).status, "TRANSPORT_CHARGE_REQUIRED");
});

test("the payer follows the category, and any policy payer passed in is ignored", () => {
  assert.equal(rules.payerFor("WRONG_DAMAGED"), "STORE");
  assert.equal(rules.payerFor("CUSTOMER_RETURN"), "CUSTOMER");
  assert.equal(rules.payerFor("EXCHANGE"), null);
  assert.equal(calc({ policyPayer: "STORE", recordedTransportPaise: 8000 }).final_refund_paise, 37000);
  assert.equal(calc({ category: "WRONG_DAMAGED", policyPayer: "CUSTOMER", recordedTransportPaise: 8000 }).final_refund_paise, 45000);
  assert.throws(() => calc({ category: "EXCHANGE" }), /no refund/);
});

test("wrong/damaged claims always have SGS pay transport", () => {
  const result = calc({ category: "WRONG_DAMAGED", recordedTransportPaise: 8000 });
  assert.equal(result.transport_payer, "STORE");
  assert.equal(result.status, "COMPUTED");
  assert.equal(result.customer_transport_deduction_paise, 0);
  assert.equal(result.final_refund_paise, 45000);
  assert.equal(calc({ category: "WRONG_DAMAGED" }).final_refund_paise, 45000);
});

test("refund arithmetic: no discount and unknown items", () => {
  assert.equal(calc({ orderDiscountPaise: 0, recordedTransportPaise: 0 }).final_refund_paise, 50000);
  assert.throws(() => calc({ requestItems: [{ order_item_id: "zzz", quantity: 1, prior_quantity: 0 }] }));
});
