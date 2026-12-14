const AppError = require("../utils/appError");

function gramsToKilograms(weightGrams) {
  const grams = Number(weightGrams);
  if (!Number.isFinite(grams) || grams <= 0) {
    throw new AppError("A positive shipment weight is required for DTDC.", 400);
  }
  return (grams / 1000).toFixed(3).replace(/\.?0+$/, "");
}

function validateProductWeight(weight, weightUnit) {
  const numericWeight = Number(weight);
  if (
    !Number.isFinite(numericWeight) ||
    numericWeight <= 0 ||
    !["g", "kg"].includes(String(weightUnit || "").toLowerCase())
  ) {
    return null;
  }
  return Math.round(
    numericWeight * (String(weightUnit).toLowerCase() === "kg" ? 1000 : 1) * 1000,
  ) / 1000;
}

function calculateShipmentWeightGrams(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError("Shipment items are required for DTDC weight calculation.", 400);
  }
  let total = 0;
  for (const item of items) {
    const quantity = Number(item.quantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new AppError("A valid item quantity is required for DTDC weight calculation.", 400);
    }
    const weightGrams = validateProductWeight(item.weight, item.weight_unit);
    if (weightGrams === null) {
      throw new AppError(
        `A valid product weight is missing for ${item.product_name || "an order item"}.`,
        400,
      );
    }
    total += weightGrams * quantity;
  }
  if (!Number.isFinite(total) || total <= 0) {
    throw new AppError("The calculated DTDC shipment weight is invalid.", 400);
  }
  return total;
}

module.exports = {
  gramsToKilograms,
  validateProductWeight,
  calculateShipmentWeightGrams,
};
