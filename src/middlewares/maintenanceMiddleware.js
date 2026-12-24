const maintenanceService = require("../services/maintenanceService");

// Blocks CUSTOMER-FACING storefront APIs with 503 while maintenance is on.
//
// It is mounted per route prefix in app.js (see STOREFRONT_PREFIXES) and is NOT a
// global filter, so these stay reachable by construction: /api/admin/** (including
// admin login), the Razorpay and Delhivery webhooks, internal cron routes,
// /api/health, /api/maintenance and /uploads.
//
// Settings are read from the database on every request, so a change applies to the
// next request with no restart. If the settings cannot be read, the request is let
// through: an unreadable settings row must never take the whole store offline.
// Guest payment verification must keep working while maintenance is on, so a guest
// who has just paid can complete their order. Exact method + path only: every
// other /guest route stays blocked. Express matches routes case-insensitively and
// ignores a trailing slash, so the comparison does too. The route's own signature
// and order-ownership checks are unchanged.
const EXEMPT_PATHS = new Set([
  "/api/guest/payments/razorpay/verify",
  "/guest/payments/razorpay/verify",
]);

function isExempt(request) {
  if (request.method !== "POST") return false;
  const path = String(request.originalUrl || "").split("?")[0].replace(/\/+$/, "").toLowerCase();
  return EXEMPT_PATHS.has(path);
}

async function maintenanceGuard(request, response, next) {
  if (isExempt(request)) {
    next();
    return;
  }
  let settings;
  try {
    settings = await maintenanceService.readSettings();
  } catch (error) {
    console.error(JSON.stringify({
      event: "maintenance_check_failed",
      requestId: request.requestId || null,
      code: error?.code || error?.name || "ERROR",
    }));
    next();
    return;
  }
  if (!settings.is_enabled) {
    next();
    return;
  }
  response.set("Cache-Control", "no-store");
  response.status(503).json({
    success: false,
    message: settings.heading,
    errors: [],
    maintenance: true,
    data: { maintenance: maintenanceService.getPublicView(settings) },
  });
}

module.exports = maintenanceGuard;
module.exports.EXEMPT_PATHS = EXEMPT_PATHS;
