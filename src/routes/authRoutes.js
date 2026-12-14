const express = require("express");
const authController = require("../controllers/authController");
const authMiddleware = require("../middlewares/authMiddleware");
const customerMiddleware = require("../middlewares/customerMiddleware");
const validate = require("../middlewares/validateMiddleware");
const { authLimiter, otpLimiter } = require("../middlewares/rateLimitMiddleware");
const {
  signupSchema,
  sendOtpSchema,
  verifyOtpSchema,
} = require("../validators/authValidators");

const router = express.Router();

router.post("/signup", otpLimiter, validate(signupSchema), authController.signup);
router.post("/send-otp", otpLimiter, validate(sendOtpSchema), authController.sendOtp);
router.post("/verify-otp", authLimiter, validate(verifyOtpSchema), authController.verifyOtp);
router.post("/login", otpLimiter, validate(sendOtpSchema), authController.login);
router.post("/logout", authController.logout);
router.get("/me", authMiddleware, customerMiddleware, authController.me);

module.exports = router;
