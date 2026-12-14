const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const orderService = require("../services/orderService");

const verify = asyncHandler(async (request, response) => {
  const order = await orderService.verifyCustomerPayment(
    request.auth.sub,
    request.body,
  );
  success(response, "Payment verified successfully.", { order });
});

const webhook = asyncHandler(async (request, response) => {
  await orderService.handleWebhook(
    request.body,
    request.get("x-razorpay-signature"),
  );
  success(response, "Webhook processed.");
});

module.exports = { verify, webhook };
