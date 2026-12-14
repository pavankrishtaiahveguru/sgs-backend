const { randomUUID } = require("node:crypto");
const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const delhiveryService = require("../services/delhiveryService");
const { recordOperation } = require("../services/delhiveryDiagnosticsService");

const checkServiceability = asyncHandler(async (request, response) => {
  const serviceability = await delhiveryService.checkOrderServiceability(
    request.params.id,
  );
  success(response, "Delhivery serviceability checked.", { serviceability });
});

const createShipment = asyncHandler(async (request, response) => {
  const shipment = await delhiveryService.createOrderShipment(request.params.id);
  success(response, "Delhivery shipment created.", { shipment }, 201);
});

const resolveUnknownShipment = asyncHandler(async (request, response) => {
  const shipment = await delhiveryService.resolveUnknownOrderShipment(
    request.params.id,
    request.admin.id,
    {
      awb: request.body.awb,
      confirmedNotCreated: request.body.confirmed_not_created,
      reason: request.body.reason,
    },
  );
  success(response, "Delhivery shipment attempt reconciled.", { shipment });
});

const getLabel = asyncHandler(async (request, response) => {
  const label = await delhiveryService.getOrderShippingLabel(request.params.id);
  success(response, "Shipping label fetched.", { label });
});

const createPickupRequest = asyncHandler(async (request, response) => {
  const pickup = await delhiveryService.requestPickup({
    pickupDate: request.body.pickup_date,
    pickupTime: request.body.pickup_time,
    adminId: request.admin.id,
  });
  success(response, "Delhivery pickup request submitted.", { pickup }, 201);
});

const refreshTracking = asyncHandler(async (request, response) => {
  const tracking = await delhiveryService.refreshOrderTracking(request.params.id);
  success(response, "Delhivery tracking refreshed.", { tracking });
});

const scanPush = asyncHandler(async (request, response) => {
  const requestId = randomUUID();
  const startedAt = Date.now();
  try {
    delhiveryService.authenticateWebhook(request);
    const result = await delhiveryService.processScanPush(request.body);
    await recordOperation({
      operationName: "WEBHOOK_SCAN_PUSH",
      requestId,
      httpMethod: "INTERNAL",
      endpointPath: "internal/webhook/scan-push",
      requestPayload: request.body,
      responsePayload: result,
      httpStatus: 200,
      success: true,
      durationMs: Date.now() - startedAt,
    });
    success(response, "Delhivery scan event received.", result);
  } catch (error) {
    await recordOperation({
      operationName: "WEBHOOK_SCAN_PUSH",
      requestId,
      httpMethod: "INTERNAL",
      endpointPath: "internal/webhook/scan-push",
      requestPayload: request.body,
      httpStatus: error.statusCode || 500,
      success: false,
      errorCode: error.statusCode === 401
        ? "WEBHOOK_AUTH_FAILED"
        : error.statusCode === 400
          ? "INVALID_WEBHOOK_PAYLOAD"
          : error.code || "WEBHOOK_PROCESSING_FAILED",
      errorMessage: error.message,
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
});

module.exports = {
  checkServiceability,
  createShipment,
  resolveUnknownShipment,
  getLabel,
  createPickupRequest,
  refreshTracking,
  scanPush,
};
