const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const trackOrderService = require("../services/trackOrderService");
const {
  trackingCookieOptions,
  trackingCookieName,
  clearTrackingCookies,
} = require("../utils/trackingCookie");

const requestCode = asyncHandler(async (request, response) => {
  await trackOrderService.requestCode({
    orderNumber: request.body.order_number,
    contact: request.body.contact,
  });
  success(response, "If those details match an order, a verification code has been sent to the email on it.");
});

const verifyCode = asyncHandler(async (request, response) => {
  const { orderId, accessToken } = await trackOrderService.verifyCode({
    orderNumber: request.body.order_number,
    contact: request.body.contact,
    otp: request.body.otp,
  });
  response.cookie(trackingCookieName(orderId), accessToken, {
    ...trackingCookieOptions,
    maxAge: trackOrderService.ACCESS_TTL_SECONDS * 1000,
  });
  success(response, "Order verified.", { order_id: orderId });
});

const getOrder = asyncHandler(async (request, response) => {
  response.set("Cache-Control", "no-store");
  const order = await trackOrderService.getTrackedOrder(request.params.id, {
    trackingToken: request.cookies?.[trackingCookieName(request.params.id)],
    sessionToken: request.cookies?.sgs_auth_token,
    guestToken: request.get("x-guest-order-token"),
  });
  success(response, "Order fetched successfully.", { order });
});

const end = (request, response) => {
  clearTrackingCookies(request, response);
  success(response, "Order tracking access ended.");
};

module.exports = { requestCode, verifyCode, getOrder, end };
