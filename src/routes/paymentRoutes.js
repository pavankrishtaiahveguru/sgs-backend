const express = require("express");
const validate = require("../middlewares/validateMiddleware");
const paymentController = require("../controllers/paymentController");
const { paymentVerifySchema } = require("../validators/paymentValidators");

const router = express.Router();

router.post(
  "/razorpay/verify",
  validate(paymentVerifySchema),
  paymentController.verify,
);

module.exports = router;
