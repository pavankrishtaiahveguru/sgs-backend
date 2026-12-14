const rateLimit = require("express-rate-limit");

function createLimiter(limit, message) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { success: false, message, errors: [] },
  });
}

module.exports = {
  guestQuoteLimiter: createLimiter(
    30,
    "Too many guest checkout quote requests. Please try again later.",
  ),
  guestOrderLimiter: createLimiter(
    5,
    "Too many guest order attempts. Please try again later.",
  ),
  guestReviewLimiter: createLimiter(
    5,
    "Too many guest review attempts. Please try again later.",
  ),
  guestTrackingLimiter: createLimiter(
    30,
    "Too many guest order requests. Please try again later.",
  ),
};
