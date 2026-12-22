const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveUnitShipping,
  calculatePackage,
  chargeableWeight,
  getCourierWeightConfig,
  VOLUMETRIC_STATUS,
} = require("../src/services/packageCalculationService");

const row = (over = {}) => ({ weight: 400, weight_unit: "g", ...over });
const line = (name, quantity, over) => ({
  name,
  quantity,
  shipping: resolveUnitShipping(row(over)),
});
const noConfig = {};
const cfg = (over = {}) => ({ ...over });

test("variant weight wins over the parent; the two are never added", () => {
  const unit = resolveUnitShipping(
    row({ weight: 400, weight_unit: "g", variant_weight: 0.25, variant_weight_unit: "kg" }),
  );
  assert.equal(unit.weightGrams, 250);
  assert.equal(unit.weightSource, "VARIANT");
});

test("variant without its own weight falls back to the parent product", () => {
  const unit = resolveUnitShipping(row({ variant_weight: null, variant_weight_unit: null }));
  assert.equal(unit.weightGrams, 400);
  assert.equal(unit.weightSource, "PRODUCT");
});

test("variant dimensions fall back to the product's, and incomplete sets are ignored", () => {
  const product = { product_length_cm: 10, product_width_cm: 8, product_height_cm: 4 };
  assert.deepEqual(resolveUnitShipping(row(product)).dimensions, { l: 10, w: 8, h: 4 });
  const variant = { variant_length_cm: 20, variant_width_cm: 10, variant_height_cm: 5 };
  const both = resolveUnitShipping(row({ ...product, ...variant }));
  assert.deepEqual(both.dimensions, { l: 20, w: 10, h: 5 });
  assert.equal(both.dimensionsSource, "VARIANT");
  const partial = resolveUnitShipping(row({ ...product, variant_length_cm: 20 }));
  assert.equal(partial.dimensionsSource, "PRODUCT");
  assert.equal(resolveUnitShipping(row()).dimensions, null);
});

test("weights are multiplied by quantity across several products", () => {
  const pkg = calculatePackage(
    [line("A", 2, { weight: 200 }), line("B", 1, { weight: 350 })],
    noConfig,
  );
  assert.equal(pkg.complete, true);
  assert.equal(pkg.itemsGrams, 750);
  assert.equal(pkg.actualGrams, 750);
});

test("kilogram weights are converted to grams", () => {
  const pkg = calculatePackage([line("A", 3, { weight: 1.5, weight_unit: "kg" })], noConfig);
  assert.equal(pkg.actualGrams, 4500);
});

test("missing or invalid weight makes the package incomplete and names the product", () => {
  const pkg = calculatePackage(
    [line("A", 1, {}), line("No weight", 1, { weight: null, weight_unit: null })],
    noConfig,
  );
  assert.equal(pkg.complete, false);
  assert.deepEqual(pkg.missingWeight, ["No weight"]);
  assert.equal(chargeableWeight(pkg, "DELHIVERY", noConfig).available, false);
  assert.equal(calculatePackage([line("Bad", 1, { weight: -5 })], noConfig).complete, false);
  assert.equal(calculatePackage([], noConfig).complete, false);
  assert.equal(calculatePackage([line("Qty", 0, {})], noConfig).complete, false);
});

test("packaging weight is added only when configured", () => {
  const lines = [line("A", 1, { weight: 100 })];
  assert.equal(calculatePackage(lines, noConfig).actualGrams, 100);
  assert.equal(calculatePackage(lines, cfg({ shippingPackagingWeightGrams: "50" })).actualGrams, 150);
  assert.equal(calculatePackage(lines, cfg({ shippingPackagingWeightGrams: "-5" })).actualGrams, 100);
});

test("known dimensions without a configured divisor make the quote unavailable, never actual weight", () => {
  const pkg = calculatePackage(
    [line("A", 1, { weight: 150, product_length_cm: 30, product_width_cm: 20, product_height_cm: 10 })],
    noConfig,
  );
  for (const carrier of ["DELHIVERY", "DTDC"]) {
    const result = chargeableWeight(pkg, carrier, noConfig);
    assert.equal(result.available, false);
    assert.equal(result.reason, "VOLUMETRIC_DIVISOR_NOT_CONFIGURED");
    assert.equal(result.volumetricStatus, VOLUMETRIC_STATUS.DIVISOR_NOT_CONFIGURED);
    assert.equal(result.chargeableGrams, undefined);
  }
  // The divisors are courier specific: configuring one does not enable the other.
  const onlyDelhivery = cfg({ delhiveryVolumetricDivisor: "5000" });
  assert.equal(chargeableWeight(pkg, "DELHIVERY", onlyDelhivery).available, true);
  assert.equal(chargeableWeight(pkg, "DTDC", onlyDelhivery).available, false);
});

test("without dimensions the actual weight is used and the basis is reported", () => {
  const pkg = calculatePackage([line("A", 1, { weight: 150 })], noConfig);
  const result = chargeableWeight(pkg, "DELHIVERY", noConfig);
  assert.equal(result.available, true);
  assert.equal(result.volumetricStatus, VOLUMETRIC_STATUS.DIVISOR_NOT_CONFIGURED);
  assert.equal(result.volumetricGrams, null);
  assert.equal(result.chargeableGrams, 150);
});

test("volumetric weight above actual weight is charged", () => {
  const pkg = calculatePackage(
    [line("A", 1, { weight: 150, product_length_cm: 30, product_width_cm: 20, product_height_cm: 10 })],
    noConfig,
  );
  const result = chargeableWeight(pkg, "DELHIVERY", cfg({ delhiveryVolumetricDivisor: "5000" }));
  assert.equal(result.volumetricGrams, 1200); // 6000 cm3 / 5000 = 1.2 kg
  assert.equal(result.chargeableGrams, 1200);
  assert.equal(result.volumetricStatus, VOLUMETRIC_STATUS.APPLIED);
});

test("actual weight above volumetric weight is charged", () => {
  const pkg = calculatePackage(
    [line("A", 1, { weight: 2000, product_length_cm: 10, product_width_cm: 10, product_height_cm: 10 })],
    noConfig,
  );
  const result = chargeableWeight(pkg, "DELHIVERY", cfg({ delhiveryVolumetricDivisor: "5000" }));
  assert.equal(result.volumetricGrams, 200);
  assert.equal(result.chargeableGrams, 2000);
});

test("rounding is configurable per courier and always rounds up", () => {
  const pkg = calculatePackage([line("A", 1, { weight: 501.2 })], noConfig);
  assert.equal(chargeableWeight(pkg, "DELHIVERY", noConfig).chargeableGrams, 502);
  const rounded = cfg({ delhiveryWeightRoundingGrams: "500" });
  assert.equal(chargeableWeight(pkg, "DELHIVERY", rounded).chargeableGrams, 1000);
  assert.equal(chargeableWeight(pkg, "DTDC", rounded).chargeableGrams, 502);
  const exact = calculatePackage([line("A", 1, { weight: 500 })], noConfig);
  assert.equal(chargeableWeight(exact, "DELHIVERY", rounded).chargeableGrams, 500);
});

test("a parcel of several units has unknown dimensions, so volumetric is not guessed", () => {
  const dims = { product_length_cm: 10, product_width_cm: 10, product_height_cm: 10 };
  const several = calculatePackage([line("A", 2, { weight: 100, ...dims })], noConfig);
  assert.equal(several.dimensions, null);
  const result = chargeableWeight(several, "DELHIVERY", cfg({ delhiveryVolumetricDivisor: "5000" }));
  assert.equal(result.volumetricStatus, VOLUMETRIC_STATUS.DIMENSIONS_UNKNOWN);
  assert.equal(result.chargeableGrams, 200);
});

test("courier configuration is independent and invalid values are ignored", () => {
  const config = cfg({ delhiveryVolumetricDivisor: "5000", dtdcVolumetricDivisor: "abc" });
  assert.equal(getCourierWeightConfig("DELHIVERY", config).divisor, 5000);
  assert.equal(getCourierWeightConfig("DTDC", config).divisor, null);
  assert.equal(getCourierWeightConfig("RAPIDO", config).divisor, null);
});
