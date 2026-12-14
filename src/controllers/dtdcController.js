const fs = require("node:fs");
const path = require("node:path");
const asyncHandler = require("../utils/asyncHandler");
const AppError = require("../utils/appError");
const { success } = require("../utils/apiResponse");
const { env } = require("../config/env");
const dtdcShipmentService = require("../services/dtdcShipmentService");
const dtdcDiagnosticsRepository = require("../repositories/dtdcDiagnosticsRepository");
const customerService = require("../services/customerService");

const getStatus = asyncHandler(async (_request, response) => {
  success(response, "DTDC configuration status fetched.", {
    dtdc: await dtdcShipmentService.getStatus(),
  });
});

const checkServiceability = asyncHandler(async (request, response) => {
  const serviceability = await dtdcShipmentService.checkPincode(request.params.id);
  success(response, "DTDC serviceability checked.", { serviceability });
});

const createShipment = asyncHandler(async (request, response) => {
  const shipment = await dtdcShipmentService.createShipment(
    request.params.id,
    request.body,
  );
  success(response, "DTDC shipment created.", { shipment }, 201);
});

const getLabel = asyncHandler(async (request, response) => {
  const label = await dtdcShipmentService.getLabel(request.params.id);
  success(response, "DTDC shipping label fetched.", { label });
});

const downloadLabel = asyncHandler(async (request, response) => {
  const label = await dtdcShipmentService.getLabel(request.params.id);
  const absolutePath = path.resolve(env.uploadDir, label.file_path);
  const relative = path.relative(path.resolve(env.uploadDir), absolutePath);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new AppError("Invalid DTDC document path.", 500);
  }
  if (!fs.existsSync(absolutePath)) {
    throw new AppError("DTDC shipping label is unavailable.", 404);
  }
  response.setHeader("Content-Type", "application/pdf");
  response.setHeader("Content-Disposition", "inline; filename=\"dtdc-shipping-label.pdf\"");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "private, no-store");
  fs.createReadStream(absolutePath).pipe(response);
});

const downloadCustomerLabel = asyncHandler(async (request, response) => {
  await customerService.getOwnOrder(request.auth.sub, request.params.id);
  await downloadLabel(request, response);
});

const refreshTracking = asyncHandler(async (request, response) => {
  const tracking = await dtdcShipmentService.refreshTracking(
    request.params.id,
    request.body,
  );
  success(response, "DTDC tracking refreshed.", { tracking });
});

const cancelShipment = asyncHandler(async (request, response) => {
  const reason = String(request.body.reason || "").trim();
  if (reason.length < 5 || reason.length > 500) {
    throw new AppError("Provide a cancellation reason between 5 and 500 characters.", 400);
  }
  const cancellation = await dtdcShipmentService.cancelShipment(
    request.params.id,
    request.admin.id,
    reason,
  );
  success(response, "DTDC cancellation confirmed.", { cancellation });
});

const getEpod = asyncHandler(async (request, response) => {
  const epod = await dtdcShipmentService.getEpod(request.params.id);
  success(response, "DTDC ePOD retrieved.", { epod });
});

const reconcileUnknownBooking = asyncHandler(async (request, response) => {
  const reconciliation = await dtdcShipmentService.reconcileUnknownBooking(
    request.params.id,
    request.admin.id,
    request.body,
  );
  success(response, "DTDC unknown booking reconciliation completed.", {
    reconciliation,
  });
});

const reconcileUnknownCancellation = asyncHandler(async (request, response) => {
  const reconciliation = await dtdcShipmentService.reconcileUnknownCancellation(
    request.params.id,
    request.admin.id,
    request.body,
  );
  success(response, "DTDC unknown cancellation reconciliation completed.", {
    reconciliation,
  });
});

const listDiagnostics = asyncHandler(async (request, response) => {
  const result = await dtdcDiagnosticsRepository.listOperations({
    orderNumber: request.query.order_number,
    operation: request.query.operation,
    success:
      request.query.success === undefined
        ? undefined
        : request.query.success === "true",
    page: request.query.page,
    limit: request.query.limit,
  });
  success(response, "DTDC diagnostics fetched.", result);
});

const getDiagnostic = asyncHandler(async (request, response) => {
  const operation = await dtdcDiagnosticsRepository.getOperationById(
    request.params.operationId,
  );
  if (!operation) throw new AppError("DTDC diagnostic operation not found.", 404);
  success(response, "DTDC diagnostic operation fetched.", { operation });
});

module.exports = {
  getStatus,
  checkServiceability,
  createShipment,
  getLabel,
  downloadLabel,
  downloadCustomerLabel,
  refreshTracking,
  cancelShipment,
  getEpod,
  reconcileUnknownBooking,
  reconcileUnknownCancellation,
  listDiagnostics,
  getDiagnostic,
};
