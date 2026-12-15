const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  createCouponSchema,
  updateCouponSchema,
} = require("../src/validators/couponValidators");

test("coupon create validation accepts percentage and fixed coupons", () => {
  const percentage = createCouponSchema.safeParse({
    code: "  save20 ",
    discount_type: "percentage",
    discount_value: 20,
    maximum_discount: 500,
    minimum_order_amount: 100,
    maximum_order_amount: 2000,
    usage_limit: 100,
    per_customer_limit: 2,
    first_order_only: true,
    free_shipping: false,
  });
  assert.equal(percentage.success, true);
  assert.equal(percentage.data.code, "SAVE20");

  const fixed = createCouponSchema.safeParse({
    code: "FIXED50",
    discount_type: "fixed",
    discount_value: 50,
  });
  assert.equal(fixed.success, true);
});

test("coupon validation rejects invalid codes and backwards validity ranges", () => {
  assert.equal(createCouponSchema.safeParse({
    code: "BAD CODE",
    discount_type: "fixed",
    discount_value: 10,
  }).success, false);

  assert.equal(createCouponSchema.safeParse({
    code: "BACKWARD",
    discount_type: "fixed",
    discount_value: 10,
    start_date: "2026-12-20T10:00",
    end_date: "2026-12-19T10:00",
  }).success, false);
});

test("partial coupon updates preserve omitted restriction fields", () => {
  const statusOnly = updateCouponSchema.safeParse({ active: false });
  assert.equal(statusOnly.success, true);
  assert.equal(statusOnly.data.active, false);
  assert.equal(statusOnly.data.categories, undefined);
  assert.equal(statusOnly.data.products, undefined);
});
