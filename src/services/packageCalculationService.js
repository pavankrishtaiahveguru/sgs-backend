// Central shipment package calculation. Pure functions: no database, no
// network. Weights are kept in grams and dimensions in centimetres throughout;
// conversion to a courier's unit happens only at that courier's API boundary.
const { env } = require("../config/env");

const VOLUMETRIC_STATUS = Object.freeze({
  APPLIED: "APPLIED",
  DIVISOR_NOT_CONFIGURED: "DIVISOR_NOT_CONFIGURED",
  DIMENSIONS_UNKNOWN: "DIMENSIONS_UNKNOWN",
});

function positiveNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function weightToGrams(weight, unit) {
  const number = positiveNumber(weight);
  if (number === null || !["g", "kg"].includes(unit)) return null;
  return number * (unit === "kg" ? 1000 : 1);
}

function dimensionsOf(length, width, height) {
  const l = positiveNumber(length);
  const w = positiveNumber(width);
  const h = positiveNumber(height);
  return l !== null && w !== null && h !== null ? { l, w, h } : null;
}

// A variant's own weight/dimensions win; otherwise the parent product's are
// used. Weight is never added across parent and variant.
function resolveUnitShipping(row) {
  const variantWeight = weightToGrams(row.variant_weight, row.variant_weight_unit);
  const productWeight = weightToGrams(row.weight, row.weight_unit);
  const variantDimensions = dimensionsOf(
    row.variant_length_cm,
    row.variant_width_cm,
    row.variant_height_cm,
  );
  const productDimensions = dimensionsOf(
    row.product_length_cm,
    row.product_width_cm,
    row.product_height_cm,
  );
  return {
    weightGrams: variantWeight ?? productWeight,
    weightSource: variantWeight !== null ? "VARIANT" : productWeight !== null ? "PRODUCT" : null,
    dimensions: variantDimensions ?? productDimensions,
    dimensionsSource: variantDimensions
      ? "VARIANT"
      : productDimensions
        ? "PRODUCT"
        : null,
  };
}

function parseOptional(value, { integer = false } = {}) {
  const number = positiveNumber(value);
  if (number === null) return null;
  return integer ? Math.floor(number) || null : number;
}

function getPackagingWeightGrams(config = env) {
  const raw = config.shippingPackagingWeightGrams;
  if (raw === undefined || raw === null || raw === "") return 0;
  const number = Number(raw);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

// Per-courier settings come only from configuration. A missing divisor is
// reported, never defaulted.
function getCourierWeightConfig(carrier, config = env) {
  if (carrier === "DELHIVERY") {
    return {
      divisor: parseOptional(config.delhiveryVolumetricDivisor),
      roundingGrams: parseOptional(config.delhiveryWeightRoundingGrams, { integer: true }) || 1,
    };
  }
  if (carrier === "DTDC") {
    return {
      divisor: parseOptional(config.dtdcVolumetricDivisor),
      roundingGrams: parseOptional(config.dtdcWeightRoundingGrams, { integer: true }) || 1,
    };
  }
  return { divisor: null, roundingGrams: 1 };
}

// lines: [{ name, quantity, shipping: resolveUnitShipping(...) }]
function calculatePackage(lines, config = env) {
  const missingWeight = [];
  let itemsGrams = 0;
  let totalUnits = 0;
  for (const line of lines) {
    const quantity = Number(line.quantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      missingWeight.push(line.name);
      continue;
    }
    totalUnits += quantity;
    if (line.shipping.weightGrams === null) {
      missingWeight.push(line.name);
    } else {
      itemsGrams += line.shipping.weightGrams * quantity;
    }
  }
  if (lines.length === 0 || missingWeight.length > 0) {
    return { complete: false, missingWeight, actualGrams: null };
  }
  const packagingGrams = getPackagingWeightGrams(config);
  const actualGrams = itemsGrams + packagingGrams;

  // There is no defensible way to derive a combined parcel size from several
  // units' dimensions, so only a single-unit parcel has known dimensions.
  // Anything larger needs admin-confirmed package dimensions.
  const dimensions =
    totalUnits === 1 && lines.length === 1 ? lines[0].shipping.dimensions : null;

  return {
    complete: true,
    missingWeight: [],
    itemsGrams,
    packagingGrams,
    actualGrams,
    totalUnits,
    dimensions,
  };
}

function ceilToMultiple(value, step) {
  return Math.ceil(value / step - 1e-9) * step;
}

// Chargeable weight for one courier = max(actual, volumetric), rounded up.
// volumetric = L*W*H / divisor (cm^3 per kg), converted to grams.
function chargeableWeight(pkg, carrier, config = env) {
  if (!pkg.complete) return { available: false, reason: "WEIGHT_MISSING" };
  const { divisor, roundingGrams } = getCourierWeightConfig(carrier, config);
  let volumetricGrams = null;
  let status;
  if (!divisor) {
    // Known dimensions mean the courier will weigh the parcel volumetrically.
    // Without the courier's divisor that charge cannot be calculated, and
    // quoting on actual weight alone would under-price the shipment.
    if (pkg.dimensions) {
      return {
        available: false,
        reason: "VOLUMETRIC_DIVISOR_NOT_CONFIGURED",
        carrier,
        actualGrams: pkg.actualGrams,
        volumetricStatus: VOLUMETRIC_STATUS.DIVISOR_NOT_CONFIGURED,
      };
    }
    status = VOLUMETRIC_STATUS.DIVISOR_NOT_CONFIGURED;
  } else if (!pkg.dimensions) {
    status = VOLUMETRIC_STATUS.DIMENSIONS_UNKNOWN;
  } else {
    const { l, w, h } = pkg.dimensions;
    volumetricGrams = ((l * w * h) / divisor) * 1000;
    status = VOLUMETRIC_STATUS.APPLIED;
  }
  const basis = Math.max(pkg.actualGrams, volumetricGrams ?? 0);
  return {
    available: true,
    carrier,
    actualGrams: pkg.actualGrams,
    volumetricGrams,
    volumetricStatus: status,
    divisor: divisor || null,
    roundingGrams,
    chargeableGrams: ceilToMultiple(basis, roundingGrams),
  };
}

module.exports = {
  VOLUMETRIC_STATUS,
  weightToGrams,
  resolveUnitShipping,
  getPackagingWeightGrams,
  getCourierWeightConfig,
  calculatePackage,
  chargeableWeight,
};
