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

const getById = asyncHandler(async (request, response) => {
  const orders = await orderRepository.getAllOrders();
  const order = orders.find((item) => item.id === request.params.id);
  if (!order) throw new AppError("Order not found.", 404);
  const tracking = await orderTrackingRepository.getTrackingDetails(order.id, {
    admin: true,
  });
  success(response, "Order fetched successfully.", {
    order: { ...order, ...tracking },
  });
});

const updateStatus = asyncHandler(async (request, response) => {
  const status = String(request.body.shipping_status || "").toUpperCase();
  if (status !== "PROCESSING") {
    throw new AppError(
      "Admins can set Processing before shipment; courier milestones are updated from Delhivery tracking.",
      400,
    );
  }
  const reason = typeof request.body.reason === "string"
    ? request.body.reason.trim()
    : "";
  if (reason.length < 5 || reason.length > 500) {
    throw new AppError("Provide a reason between 5 and 500 characters.", 400);
  }
  const order = await orderRepository.markOrderProcessing(
    request.params.id,
    request.admin.id,
    reason,
  );
  if (!order) throw new AppError("Order not found.", 404);
  success(response, "Order status updated successfully.", { order });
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
