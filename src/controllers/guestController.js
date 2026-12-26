const { clearTrackingCookies } = require("../utils/trackingCookie");
const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const orderService = require("../services/orderService");

const checkoutQuote = asyncHandler(async (request, response) => {
  const quote = await orderService.buildQuote(null, request.body);
  success(response, "Guest checkout quote calculated.", { quote });
});

const createOrder = asyncHandler(async (request, response) => {
  const result = await orderService.createGuestOrder(request.body);
  success(response, "Guest Razorpay order created.", result, 201);
});

const logout = asyncHandler(async (request, response) => {
  await orderService.revokeGuestOrderAccessTokens(request.body.tokens);
  clearTrackingCookies(request, response);
  success(response, "Guest session ended.");
});

const getOrderById = asyncHandler(async (request, response) => {
  const order = await orderService.getGuestOrder(
    request.params.id,
    request.get("x-guest-order-token"),
  );
  success(response, "Guest order fetched successfully.", { order });
});

const verifyPayment = asyncHandler(async (request, response) => {
  const order = await orderService.verifyGuestPayment(
    request.get("x-guest-order-token"),
    request.body,
  );
  success(response, "Guest payment verified successfully.", { order });
});

module.exports = {
  checkoutQuote,
  createOrder,
  logout,
  getOrderById,
  verifyPayment,
};
