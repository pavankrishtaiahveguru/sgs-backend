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

const downloadLabel = asyncHandler(async (request, response) => {
  const { bytes, filename } = await delhiveryService.getOrderShippingLabelPdf(request.params.id);
  response.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Content-Length": String(bytes.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.status(200).send(bytes);
});

const createPickupRequest = asyncHandler(async (request, response) => {
  const pickup = await delhiveryService.requestPickup({
    pickupDate: request.body.pickup_date,
    pickupTime: request.body.pickup_time,
    shipmentIds: request.body.shipment_ids,
    adminId: request.admin.id,
  });
  success(response, "Delhivery pickup request submitted.", { pickup }, 201);
});

const listPickupRequests = asyncHandler(async (_request, response) => {
  const pickups = await delhiveryService.listPickupRequests();
  success(response, "Delhivery pickup requests fetched.", { pickups });
});

const resolvePickupRequest = asyncHandler(async (request, response) => {
  const pickup = await delhiveryService.resolvePickupRequest(
    request.params.pickupId,
    request.admin.id,
    {
      outcome: request.body.outcome,
      reason: request.body.reason,
      providerReference: request.body.provider_reference,
    },
  );
  success(response, "Delhivery pickup request resolved.", { pickup });
});

const refreshTracking = asyncHandler(async (request, response) => {
  const tracking = await delhiveryService.refreshOrderTracking(request.params.id);
  success(response, "Delhivery tracking refreshed.", { tracking });
});

// Authentication runs in delhiveryWebhookMiddleware before the body is parsed.
// Diagnostics deliberately keep no part of the request body.
const scanPush = asyncHandler(async (request, response) => {
  const startedAt = Date.now();
  const record = (entry) => recordOperation({
    operationName: "WEBHOOK_SCAN_PUSH",
    requestId: randomUUID(),
    httpMethod: "INTERNAL",
    endpointPath: "internal/webhook/scan-push",
    durationMs: Date.now() - startedAt,
    ...entry,
  });
  let result;
  try {
    result = await delhiveryService.processScanPush(request.body);
  } catch (error) {
    const invalid = error.statusCode === 400;
    await record({
      httpStatus: error.statusCode || 500,
      success: false,
      errorCode: invalid ? "INVALID_WEBHOOK_PAYLOAD" : "WEBHOOK_PROCESSING_FAILED",
      errorMessage: invalid ? "Invalid scan payload." : "Scan processing failed.",
    });
    throw error;
  }
  await record({ httpStatus: 200, success: true });
  success(response, "Delhivery scan event received.", result);
});

module.exports = {
  checkServiceability,
  createShipment,
  resolveUnknownShipment,
  getLabel,
  downloadLabel,
  createPickupRequest,
  listPickupRequests,
  resolvePickupRequest,
  refreshTracking,
  scanPush,
};
