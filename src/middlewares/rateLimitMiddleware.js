const rateLimit = require("express-rate-limit");

function createLimiter(windowMs, limit, message) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { success: false, message, errors: [] },
  });
}

module.exports = {
  authLimiter: createLimiter(15 * 60 * 1000, 10, "Too many authentication attempts."),
  otpLimiter: createLimiter(15 * 60 * 1000, 5, "Too many OTP requests."),
};
