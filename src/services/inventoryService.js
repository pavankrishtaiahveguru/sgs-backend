const inventoryRepository = require("../repositories/inventoryRepository");
const AppError = require("../utils/appError");

async function listInventory() {
  return inventoryRepository.getInventory();
}

async function adjustStock(data, adminId) {
  const result = await inventoryRepository.adjustStock({
    productId: data.product_id,
    variantId: data.variant_id || null,
    type: data.type,
    quantity: data.quantity,
    reason: data.reason,
    adminId,
  });
  if (result.status === "not_found") {
    throw new AppError("Product or variant not found.", 404);
  }
  if (result.status === "insufficient") {
    throw new AppError("Insufficient stock.", 400);
  }
  if (result.status === "reserved") {
    throw new AppError(
      "Stock cannot be reduced below quantities reserved for pending orders.",
      409,
    );
  }
  return result;
}

async function listTransactions(productId) {
  return inventoryRepository.getTransactions(productId);
}

async function setVariantThreshold(variantId, threshold) {
  const inventory = await inventoryRepository.setVariantThreshold(
    variantId,
    threshold,
  );
  if (!inventory) throw new AppError("Variant not found.", 404);
  return inventory;
}

module.exports = {
  listInventory,
  adjustStock,
  listTransactions,
  setVariantThreshold,
};
