const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const AppError = require("../utils/appError");
const orderRepository = require("../repositories/orderRepository");
const orderTrackingRepository = require("../repositories/orderTrackingRepository");
const orderService = require("../services/orderService");

const list = asyncHandler(async (_request, response) => {
  const orders = await orderRepository.getAllOrders();
  success(response, "Orders fetched successfully.", { orders });
});

async function loadAdminDetail(orderId) {
  const orders = await orderRepository.getAllOrders();
  const order = orders.find((item) => item.id === orderId);
  if (!order) return null;
  const tracking = await orderTrackingRepository.getTrackingDetails(order.id, {
    admin: true,
  });
  return { ...order, ...tracking };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function assertOrderId(id) {
  // A malformed id would otherwise reach PostgreSQL and surface as a 500.
  if (!UUID_PATTERN.test(String(id))) throw new AppError("Invalid order ID.", 400);
}

const getById = asyncHandler(async (request, response) => {
  assertOrderId(request.params.id);
  const order = await loadAdminDetail(request.params.id);
  if (!order) throw new AppError("Order not found.", 404);
  success(response, "Order fetched successfully.", { order });
});

const MANUAL_DELIVERY_STATUSES = ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"];

const updateStatus = asyncHandler(async (request, response) => {
  assertOrderId(request.params.id);
  if (request.body.delivery_event !== undefined) {
    if (request.body.delivery_event !== "DELIVERY_FAILED") {
      throw new AppError("Unsupported delivery event.", 400);
    }
    const failureReason = typeof request.body.reason === "string"
      ? request.body.reason.trim()
      : "";
    if (failureReason.length < 5 || failureReason.length > 500) {
      throw new AppError("Provide a reason between 5 and 500 characters.", 400);
    }
    const attemptKey = request.body.attempt_key;
    if (
      attemptKey !== undefined &&
      !(typeof attemptKey === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(attemptKey))
    ) {
      throw new AppError("Invalid attempt key.", 400);
    }
    const failed = await orderRepository.recordRapidoDeliveryFailed(
      request.params.id,
      request.admin.id,
      failureReason,
      attemptKey,
    );
    if (!failed) throw new AppError("Order not found.", 404);
    return success(response, "Failed delivery recorded.", { order: failed });
  }
  const status = String(request.body.shipping_status || "").toUpperCase();
  const isManualDeliveryStatus = MANUAL_DELIVERY_STATUSES.includes(status);
  if (status !== "PROCESSING" && !isManualDeliveryStatus) {
    throw new AppError(
      "Admins can set Processing before shipment, and manual delivery progress for Rapido Local orders; carrier milestones come from carrier tracking.",
      400,
    );
  }
  const reason = typeof request.body.reason === "string"
    ? request.body.reason.trim()
    : "";
  if (reason.length < 5 || reason.length > 500) {
    throw new AppError("Provide a reason between 5 and 500 characters.", 400);
  }
  const order = isManualDeliveryStatus
    ? await orderRepository.markRapidoLocalStatus(
        request.params.id,
        request.admin.id,
        status,
        reason,
      )
    : await orderRepository.markOrderProcessing(
        request.params.id,
        request.admin.id,
        reason,
      );
  if (!order) throw new AppError("Order not found.", 404);
  // Return the same detail shape as GET /:id so the admin UI can render the
  // persisted state straight from this response.
  const detail = await loadAdminDetail(request.params.id);
  success(response, "Order status updated successfully.", { order: detail || order });
});

const recordRefund = asyncHandler(async (request, response) => {
  const result = await orderService.recordManualRefund(
    request.params.id,
    request.params.paymentId,
    request.body.refund_id,
  );
  success(response, "Razorpay refund recorded successfully.", { refund: result });
});

module.exports = { list, getById, updateStatus, recordRefund };
