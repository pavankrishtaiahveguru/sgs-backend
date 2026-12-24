const { timingSafeEqual } = require("node:crypto");
const asyncHandler = require("../utils/asyncHandler");
const AppError = require("../utils/appError");
const { success } = require("../utils/apiResponse");
const { env } = require("../config/env");
const service = require("../services/notificationService");

module.exports = {
  // Secret-protected entry point for serverless schedulers (no admin session).
  // This is the only email endpoint: there is no admin or customer access to
  // notification records.
  cron: asyncHandler(async (req, res) => {
    const secret = env.notificationCronSecret;
    const supplied = req.get("x-cron-secret") || (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(String(supplied));
    const b = Buffer.from(String(secret || ""));
    if (!secret || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppError("Unauthorized.", 401);
    }
    success(res, "Queue processed.", await service.processDue({ limit: 50 }));
  }),
};
