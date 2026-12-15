const express = require("express");
const validate = require("../middlewares/validateMiddleware");
const guestController = require("../controllers/guestController");
const invoiceController = require("../controllers/invoiceController");
const {
  guestQuoteLimiter,
  guestOrderLimiter,
  guestTrackingLimiter,
} = require("../middlewares/guestRateLimitMiddleware");
const {
  guestCheckoutQuoteSchema,
  guestOrderSchema,
  guestOrderIdParamsSchema,
  guestLogoutSchema,
} = require("../validators/guestValidators");
const { paymentVerifySchema } = require("../validators/paymentValidators");

const router = express.Router();

router.post(
  "/checkout/quote",
  guestQuoteLimiter,
  validate(guestCheckoutQuoteSchema),
  guestController.checkoutQuote,
);
router.post(
  "/orders",
  guestOrderLimiter,
  validate(guestOrderSchema),
  guestController.createOrder,
);
router.post(
  "/logout",
  guestTrackingLimiter,
  validate(guestLogoutSchema),
  guestController.logout,
);
router.get(
  "/orders/:id/invoice",
  guestTrackingLimiter,
  validate(guestOrderIdParamsSchema, "params"),
  invoiceController.downloadGuest,
);
router.get(
  "/orders/:id",
  guestTrackingLimiter,
  validate(guestOrderIdParamsSchema, "params"),
  guestController.getOrderById,
);
router.post(
  "/payments/razorpay/verify",
  guestTrackingLimiter,
  validate(paymentVerifySchema),
  guestController.verifyPayment,
);

module.exports = router;
