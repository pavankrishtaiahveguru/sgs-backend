const express = require("express");
const { randomUUID } = require("node:crypto");
const cookieParser = require("cookie-parser");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const { env, getDelhiveryStatus } = require("./config/env");
const pool = require("./config/database");
const returnRoutes = require("./routes/returnRoutes");
const adminReturnRoutes = require("./routes/adminReturnRoutes");
const notificationController = require("./controllers/notificationController");
const authRoutes = require("./routes/authRoutes");
const adminAuthRoutes = require("./routes/adminAuthRoutes");
const authMiddleware = require("./middlewares/authMiddleware");
const adminMiddleware = require("./middlewares/adminMiddleware");
const categoryRoutes = require("./routes/categoryRoutes");
const adminCategoryRoutes = require("./routes/adminCategoryRoutes");
const adminSubcategoryRoutes = require("./routes/adminSubcategoryRoutes");
const adminNestedSubcategoryRoutes = require("./routes/adminNestedSubcategoryRoutes");
const nestedSubcategoryRoutes = require("./routes/nestedSubcategoryRoutes");
const adminProductRoutes = require("./routes/adminProductRoutes");
const adminInventoryRoutes = require("./routes/adminInventoryRoutes");
const productRoutes = require("./routes/productRoutes");
const bannerRoutes = require("./routes/bannerRoutes");
const adminBannerRoutes = require("./routes/adminBannerRoutes");
const reelRoutes = require("./routes/reelRoutes");
const adminReelRoutes = require("./routes/adminReelRoutes");
const reviewRoutes = require("./routes/reviewRoutes");
const adminReviewRoutes = require("./routes/adminReviewRoutes");
const adminCustomerRoutes = require("./routes/adminCustomerRoutes");
const customerRoutes = require("./routes/customerRoutes");
const guestRoutes = require("./routes/guestRoutes");
const customerMiddleware = require("./middlewares/customerMiddleware");
const paymentRoutes = require("./routes/paymentRoutes");
const paymentController = require("./controllers/paymentController");
const adminOrderRoutes = require("./routes/adminOrderRoutes");
const delhiveryController = require("./controllers/delhiveryController");
const { createDelhiveryWebhookGuards } = require("./middlewares/delhiveryWebhookMiddleware");
const adminDashboardRoutes = require("./routes/adminDashboardRoutes");
const adminCouponRoutes = require("./routes/adminCouponRoutes");
const maintenanceGuard = require("./middlewares/maintenanceMiddleware");
const maintenanceRoutes = require("./routes/maintenanceRoutes");
const trackOrderRoutes = require("./routes/trackOrderRoutes");
const adminMaintenanceRoutes = require("./routes/adminMaintenanceRoutes");
const { notFound, errorHandler } = require("./middlewares/errorMiddleware");

const app = express();

const delhiveryStartupStatus = getDelhiveryStatus();
if (["incomplete", "invalid"].includes(delhiveryStartupStatus.status)) {
  console.warn(JSON.stringify({
    event: "delhivery_configuration_warning",
    ...delhiveryStartupStatus,
  }));
}

app.disable("x-powered-by");
if (env.trustProxyHops > 0) app.set("trust proxy", env.trustProxyHops);
app.use(helmet());
app.use((request, response, next) => {
  request.requestId = request.get("x-request-id") || randomUUID();
  response.set("x-request-id", request.requestId);
  next();
});

const allowedOrigins = new Set([
  ...env.frontendUrls,
  ...env.corsAllowedOrigins,
]);
const corsOptions = {
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) {
      callback(null, true);
      return;
    }
    callback(null, false);
  },
  credentials: true,
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "X-Guest-Order-Token",
    "X-Request-Id",
  ],
  exposedHeaders: ["X-Request-Id"],
};
app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));
app.post(
  "/api/payments/razorpay/webhook",
  express.raw({ type: "application/json", limit: "1mb" }),
  paymentController.webhook,
);
// Registered ahead of the global body parsers: nothing is parsed or stored for a
// caller that has not authenticated.
app.post(
  "/api/webhooks/delhivery/scan-push",
  createDelhiveryWebhookGuards(),
  delhiveryController.scanPush,
);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));
app.use(cookieParser());
app.use(morgan(env.nodeEnv === "production" ? "combined" : "dev"));

const uploadFilePattern =
  /^\/(?:banners|categories|instagram-reels|products|subcategories|nested-subcategories)\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpe?g|png|webp|mp4|webm)$/i;
const uploadedImages = express.static(env.uploadDir, {
  dotfiles: "deny",
  fallthrough: true,
  index: false,
  immutable: true,
  maxAge: "1y",
  redirect: false,
  setHeaders(response) {
    response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    response.setHeader("X-Content-Type-Options", "nosniff");
  },
});
app.use("/uploads", (request, response, next) => {
  if (!uploadFilePattern.test(request.path)) {
    next();
    return;
  }
  uploadedImages(request, response, next);
});

// Health never depends on PostgreSQL or Delhivery. The function is considered
// healthy if it can respond; database and Delhivery state are reported
// separately. Pass ?check=db to run a bounded connectivity probe. No
// credentials, setting names or error details are returned.
async function healthHandler(request, response) {
  const databaseConfigured = Boolean(env.databaseUrl);
  const database = {
    configured: databaseConfigured,
    status: databaseConfigured ? "not_checked" : "not_configured",
  };
  if (databaseConfigured && request.query.check === "db") {
    let timer;
    try {
      await Promise.race([
        pool.query("SELECT 1"),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), 3000);
        }),
      ]);
      database.status = "ok";
    } catch {
      database.status = "unavailable";
    } finally {
      clearTimeout(timer);
    }
  }
  response.set("Cache-Control", "no-store");
  response.status(200).json({
    success: true,
    message: "Shringar General Store API is running",
    status: "ok",
    runtime: process.env.VERCEL ? "vercel" : "node",
    environment: env.nodeEnv || "unset",
    timestamp: new Date().toISOString(),
    database,
    delhivery: { status: getDelhiveryStatus().status },
  });
}
app.get("/api/health", healthHandler);
app.get("/health", healthHandler);

// Customer-facing storefront APIs, blocked with 503 while maintenance is on.
// Deliberately NOT listed (they keep working): /api/admin/** and /admin/** (admin
// login included), the Razorpay and Delhivery webhooks (registered above),
// /api/payments/razorpay/verify (completes a payment the customer already made),
// and POST /api/guest/payments/razorpay/verify + /guest/payments/razorpay/verify
// (the guest equivalent; exact paths exempted inside maintenanceGuard),
// /api/internal/** (notification cron), /api/health, /api/maintenance, /uploads.
const STOREFRONT_PREFIXES = [
  "/api/returns",
  "/api/track",
  "/api/auth", "/auth",
  "/api/guest", "/guest",
  "/api/customer", "/customer",
  "/api/categories", "/categories",
  "/api/nested-subcategories",
  "/api/products", "/products",
  "/api/banners", "/banners",
  "/api/instagram-reels", "/instagram-reels",
  "/api/reviews", "/reviews",
];
app.use(STOREFRONT_PREFIXES, maintenanceGuard);
app.use("/api/maintenance", maintenanceRoutes);

app.use("/api/returns", returnRoutes);
app.use("/api/track", trackOrderRoutes);
app.use("/api/auth", authRoutes);
app.use("/auth", authRoutes);
app.use("/api/guest", guestRoutes);
app.use("/guest", guestRoutes);
app.use(
  "/api/customer",
  authMiddleware,
  customerMiddleware,
  customerRoutes,
);
app.use(
  "/customer",
  authMiddleware,
  customerMiddleware,
  customerRoutes,
);
app.use(
  "/api/payments",
  authMiddleware,
  customerMiddleware,
  paymentRoutes,
);
app.use(
  "/payments",
  authMiddleware,
  customerMiddleware,
  paymentRoutes,
);
app.use("/api/admin/auth", adminAuthRoutes);
app.use("/admin/auth", adminAuthRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/categories", categoryRoutes);
app.use("/api/nested-subcategories", nestedSubcategoryRoutes);
app.use("/api/products", productRoutes);
app.use("/products", productRoutes);
app.use("/api/banners", bannerRoutes);
app.use("/banners", bannerRoutes);
app.use("/api/instagram-reels", reelRoutes);
app.use("/instagram-reels", reelRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/reviews", reviewRoutes);
app.use(
  "/api/admin/reviews",
  authMiddleware,
  adminMiddleware,
  adminReviewRoutes,
);
app.use(
  "/api/admin/customers",
  authMiddleware,
  adminMiddleware,
  adminCustomerRoutes,
);
app.use(
  "/api/admin/instagram-reels",
  authMiddleware,
  adminMiddleware,
  adminReelRoutes,
);
app.use(
  "/api/admin/banners",
  authMiddleware,
  adminMiddleware,
  adminBannerRoutes,
);
app.use("/api/admin/categories", authMiddleware, adminMiddleware, adminCategoryRoutes);
app.use(
  "/api/admin/subcategories",
  authMiddleware,
  adminMiddleware,
  adminSubcategoryRoutes,
);
app.use(
  "/api/admin/nested-subcategories",
  authMiddleware,
  adminMiddleware,
  adminNestedSubcategoryRoutes,
);
app.use(
  "/api/admin/products",
  authMiddleware,
  adminMiddleware,
  adminProductRoutes,
);
app.use(
  "/api/admin/inventory",
  authMiddleware,
  adminMiddleware,
  adminInventoryRoutes,
);
app.use("/api/admin/returns", authMiddleware, adminMiddleware, adminReturnRoutes);
app.get("/api/internal/notifications/process", notificationController.cron);
app.post("/api/internal/notifications/process", notificationController.cron);
app.use("/api/admin/orders", authMiddleware, adminMiddleware, adminOrderRoutes);
app.use(
  "/api/admin/dashboard",
  authMiddleware,
  adminMiddleware,
  adminDashboardRoutes,
);
app.use(
  "/api/admin/coupons",
  authMiddleware,
  adminMiddleware,
  adminCouponRoutes,
);
app.use(
  "/admin/coupons",
  authMiddleware,
  adminMiddleware,
  adminCouponRoutes,
);
app.use(
  "/api/admin/maintenance",
  authMiddleware,
  adminMiddleware,
  adminMaintenanceRoutes,
);
app.use("/api/admin", authMiddleware, adminMiddleware);
app.use(notFound);
app.use(errorHandler);

module.exports = app;