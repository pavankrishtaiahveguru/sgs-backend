const { timingSafeEqual } = require("node:crypto");
const asyncHandler = require("../utils/asyncHandler");
const AppError = require("../utils/appError");
const { success } = require("../utils/apiResponse");
const { env } = require("../config/env");
const service = require("../services/notificationService");
const transport = require("../services/emailTransport");

module.exports = {
  templates: asyncHandler(async (req, res) => {
    success(res, "Templates fetched.", {
      templates: await service.listTemplates(),
      provider: transport.status(),
    });
  }),
  updateTemplate: asyncHandler(async (req, res) => {
    const template = await service.updateTemplate(req.params.key, req.body, req.admin?.id || null);
    success(res, "Template saved.", { template });
  }),
  preview: asyncHandler(async (req, res) => {
    success(res, "Preview generated.", { preview: await service.preview(req.params.key, req.body) });
  }),
  sendTest: asyncHandler(async (req, res) => {
    const result = await service.sendTest(req.params.key, req.body.to, req.admin?.id || null, req.body);
    success(res, "Test email accepted by the provider.", result);
  }),
  list: asyncHandler(async (req, res) => {
    success(res, "Notifications fetched.", await service.listNotifications(req.query));
  }),
  retry: asyncHandler(async (req, res) => {
    success(res, "Notification queued for retry.", await service.retry(req.params.id));
  }),
  processNow: asyncHandler(async (req, res) => {
    success(res, "Queue processed.", await service.processDue({ limit: 50 }));
  }),
  // Secret-protected entry point for serverless schedulers (no admin session).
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
