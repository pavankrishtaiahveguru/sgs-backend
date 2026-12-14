const asyncHandler = require("../utils/asyncHandler");
const AppError = require("../utils/appError");
const { success } = require("../utils/apiResponse");
const diagnosticsRepository = require("../repositories/delhiveryDiagnosticsRepository");

const listOperations = asyncHandler(async (request, response) => {
  const { order_number: orderNumber, operation, success: successful } = request.query;
  const page = request.query.page === undefined ? 1 : Number(request.query.page);
  const limit = request.query.limit === undefined ? 25 : Number(request.query.limit);

  if (!Number.isInteger(page) || page < 1 || page > 10_000) {
    throw new AppError("Page must be an integer from 1 to 10000.", 400);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AppError("Limit must be an integer from 1 to 100.", 400);
  }
  if (orderNumber !== undefined &&
      (typeof orderNumber !== "string" || orderNumber.trim().length > 50)) {
    throw new AppError("Order number filter must be 50 characters or fewer.", 400);
  }
  if (operation !== undefined &&
      (typeof operation !== "string" || operation.trim().length < 1 ||
        operation.trim().length > 80)) {
    throw new AppError("Operation filter must be 1 to 80 characters.", 400);
  }
  let successFilter;
  if (successful !== undefined) {
    if (successful !== "true" && successful !== "false") {
      throw new AppError("Success filter must be true or false.", 400);
    }
    successFilter = successful === "true";
  }

  const result = await diagnosticsRepository.listOperations({
    orderNumber: orderNumber?.trim(),
    operation: operation?.trim(),
    success: successFilter,
    page,
    limit,
  });
  success(response, "Delhivery operations fetched.", result);
});

const getOperation = asyncHandler(async (request, response) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    request.params.operationId,
  )) {
    throw new AppError("A valid operation ID is required.", 400);
  }
  const operation = await diagnosticsRepository.getOperationById(
    request.params.operationId,
  );
  if (!operation) throw new AppError("Delhivery operation not found.", 404);
  success(response, "Delhivery operation fetched.", { operation });
});

module.exports = { listOperations, getOperation };
