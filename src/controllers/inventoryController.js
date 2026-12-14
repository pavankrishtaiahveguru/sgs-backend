const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const inventoryService = require("../services/inventoryService");

const list = asyncHandler(async (_request, response) => {
  const inventory = await inventoryService.listInventory();
  success(response, "Inventory fetched successfully.", { inventory });
});

const adjust = asyncHandler(async (request, response) => {
  const result = await inventoryService.adjustStock(
    request.body,
    request.admin.id,
  );
  success(response, "Stock updated successfully.", result);
});

const transactions = asyncHandler(async (request, response) => {
  const items = await inventoryService.listTransactions(
    request.query.product_id,
  );
  success(response, "Inventory transactions fetched successfully.", {
    transactions: items,
  });
});

const setThreshold = asyncHandler(async (request, response) => {
  const inventory = await inventoryService.setVariantThreshold(
    request.params.variantId,
    request.body.low_stock_threshold,
  );
  success(
    response,
    "Low-stock threshold updated successfully.",
    { inventory },
  );
});

module.exports = { list, adjust, transactions, setThreshold };
