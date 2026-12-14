const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  inventoryAdjustSchema,
  lowStockThresholdSchema,
} = require("../src/validators/inventoryValidators");

const productId = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";
const variantId = "10000000-0000-4000-8000-000000000001";

test("parses inventory add/remove/set adjustments", () => {
  assert.deepEqual(
    inventoryAdjustSchema.parse({
      product_id: productId,
      variant_id: variantId,
      type: "add",
      quantity: "5",
      reason: "New stock received",
    }),
    {
      product_id: productId,
      variant_id: variantId,
      type: "add",
      quantity: 5,
      reason: "New stock received",
    },
  );

  assert.equal(
    inventoryAdjustSchema.safeParse({
      product_id: productId,
      type: "subtract",
      quantity: 5,
    }).success,
    false,
  );
});

test("rejects negative inventory quantities and thresholds", () => {
  assert.equal(
    inventoryAdjustSchema.safeParse({
      product_id: productId,
      type: "remove",
      quantity: -1,
    }).success,
    false,
  );
  assert.equal(
    lowStockThresholdSchema.safeParse({ low_stock_threshold: "-1" }).success,
    false,
  );
});
