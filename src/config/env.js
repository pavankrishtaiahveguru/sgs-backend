const dotenv = require("dotenv");
const path = require("node:path");

const backendEnvPath = path.resolve(__dirname, "../../.env");
const backendRoot = path.resolve(__dirname, "../..");
dotenv.config({ path: backendEnvPath, override: false });

const env = {
  nodeEnv: process.env.NODE_ENV,
  port: Number(process.env.PORT),
  frontendUrls: (process.env.FRONTEND_URL || "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean),
  corsAllowedOrigins: [
    ...new Set(
      [
        process.env.CORS_ALLOWED_ORIGINS,
        process.env.FRONTEND_URL,
        "https://shringar-general-store.vercel.app",
      ]
        .filter(Boolean)
        .flatMap((value) => value.split(","))
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  ],
  databaseUrl: process.env.DATABASE_URL,
  databaseSsl: process.env.DATABASE_SSL === "true",
  databaseSslRejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false",
  databasePoolMax: Number(
    process.env.DATABASE_POOL_MAX ||
      (process.env.VERCEL ? 2 : 10),
  ),
  // Connections kept open once created, and how long any extra ones may idle.
  // Opening a connection costs far more than a query, so a long-running server
  // keeps a few. Serverless (Vercel) instances are frozen between requests and
  // must not hold connections, so their behaviour is unchanged.
  databasePoolMin: process.env.VERCEL ? 0 : 4,
  databaseIdleTimeoutMs: process.env.VERCEL ? 30_000 : 300_000,
  // Every connection is replaced once it is this old, including the kept ones
  // (0 = no limit).
  databaseMaxLifetimeSeconds: process.env.VERCEL ? 0 : 300,
  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN,
  cookieSecure: process.env.COOKIE_SECURE === "true",
  // Number of reverse proxies in front of the API (0 = none). Needed so rate
  // limits key on the real client IP instead of the proxy's address.
  trustProxyHops: Math.max(0, Number.parseInt(process.env.TRUST_PROXY_HOPS || "0", 10) || 0),
  // Email is delivered only through Resend (OTP and transactional alike). There
  // is no SMTP fallback.
  emailProvider: String(process.env.EMAIL_PROVIDER || "resend").trim().toLowerCase(),
  resendApiKey: (process.env.RESEND_API_KEY || "").trim(),
  resendFromEmail: (process.env.RESEND_FROM_EMAIL || "").trim(),
  resendFromName: (process.env.RESEND_FROM_NAME || "Shringar General Store").trim(),
  resendReplyTo: (process.env.RESEND_REPLY_TO || "").trim(),
  // Optional: ADMIN_NOTIFICATION_EMAIL (falls back to ADMIN_EMAIL).
  adminNotificationEmail: process.env.ADMIN_NOTIFICATION_EMAIL,
  storeSupportEmail: process.env.STORE_SUPPORT_EMAIL || "info@shringargeneralstore.com",
  storeSupportPhone: process.env.STORE_SUPPORT_PHONE || "+91 97394 38339",
  notificationCronSecret: process.env.NOTIFICATION_CRON_SECRET,
  // Delhivery's "Dispatched" scan is unverified as Out for Delivery, so it sends
  // no email unless this is explicitly enabled.
  delhiveryDispatchedEmailsOutForDelivery:
    process.env.DELHIVERY_DISPATCHED_IS_OUT_FOR_DELIVERY === "true",
  devOtpEnabled:
    process.env.NODE_ENV === "development" &&
    process.env.DEV_OTP_ENABLED === "true",
  razorpayKeyId: process.env.RAZORPAY_KEY_ID,
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET,
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  delhiveryEnvironment: process.env.DELHIVERY_ENVIRONMENT,
  delhiveryApiBaseUrl: process.env.DELHIVERY_API_BASE_URL,
  delhiveryApiToken: process.env.DELHIVERY_API_TOKEN,
  delhiveryPickupLocation: process.env.DELHIVERY_PICKUP_LOCATION,
  // Pincode of the registered pickup warehouse. Deliberately has no default.
  delhiveryOriginPincode: process.env.DELHIVERY_ORIGIN_PINCODE?.trim(),
  delhiveryRateCacheTtlSeconds: Number(
    process.env.DELHIVERY_RATE_CACHE_TTL_SECONDS || 120,
  ),
  delhiveryWebhookAuthHeader:
    process.env.DELHIVERY_WEBHOOK_AUTH_HEADER || "x-delhivery-webhook-auth",
  delhiveryWebhookToken: process.env.DELHIVERY_WEBHOOK_TOKEN,
  delhiveryDiagnosticsRetentionDays: Number(
    process.env.DELHIVERY_DIAGNOSTICS_RETENTION_DAYS || 90,
  ),
  dtdcEnvironment: process.env.DTDC_ENVIRONMENT,
  dtdcOrderApiBaseUrl: process.env.DTDC_ORDER_API_BASE_URL,
  dtdcLabelApiBaseUrl: process.env.DTDC_LABEL_API_BASE_URL,
  dtdcCancellationApiBaseUrl: process.env.DTDC_CANCELLATION_API_BASE_URL,
  dtdcEpodApiBaseUrl: process.env.DTDC_EPOD_API_BASE_URL,
  dtdcTrackingApiBaseUrl: process.env.DTDC_TRACKING_API_BASE_URL,
  dtdcPincodeApiBaseUrl: process.env.DTDC_PINCODE_API_BASE_URL,
  dtdcApiKey: process.env.DTDC_API_KEY,
  dtdcCustomerCode: process.env.DTDC_CUSTOMER_CODE,
  dtdcUsername: process.env.DTDC_USERNAME,
  dtdcPassword: process.env.DTDC_PASSWORD,
  dtdcTrackingToken: process.env.DTDC_TRACKING_TOKEN,
  dtdcTrackingTokenRefreshSeconds:
    process.env.DTDC_TRACKING_TOKEN_REFRESH_SECONDS
      ? Number(process.env.DTDC_TRACKING_TOKEN_REFRESH_SECONDS)
      : null,
  // Only DTDC Standard is offered. The id is supplied by DTDC for the account;
  // it is never defaulted or guessed.
  dtdcStandardServiceTypeId: process.env.DTDC_STANDARD_SERVICE_TYPE_ID,
  dtdcDefaultLoadType: process.env.DTDC_DEFAULT_LOAD_TYPE,
  dtdcDefaultConsignmentType: process.env.DTDC_DEFAULT_CONSIGNMENT_TYPE,
  dtdcCommodityId: process.env.DTDC_COMMODITY_ID,
  dtdcOriginName: process.env.DTDC_ORIGIN_NAME,
  dtdcOriginPhone: process.env.DTDC_ORIGIN_PHONE,
  dtdcOriginAlternatePhone: process.env.DTDC_ORIGIN_ALTERNATE_PHONE,
  dtdcOriginEmail: process.env.DTDC_ORIGIN_EMAIL,
  dtdcOriginAddressLine1: process.env.DTDC_ORIGIN_ADDRESS_LINE_1,
  dtdcOriginAddressLine2: process.env.DTDC_ORIGIN_ADDRESS_LINE_2,
  dtdcOriginPincode: process.env.DTDC_ORIGIN_PINCODE,
  // Package calculation. All optional: unset packaging weight is 0, unset
  // divisors mean volumetric weight is not applied for that courier, and unset
  // rounding rounds up to the next whole gram.
  shippingPackagingWeightGrams: process.env.SHIPPING_PACKAGING_WEIGHT_GRAMS,
  delhiveryVolumetricDivisor: process.env.DELHIVERY_VOLUMETRIC_DIVISOR,
  delhiveryWeightRoundingGrams: process.env.DELHIVERY_WEIGHT_ROUNDING_GRAMS,
  dtdcVolumetricDivisor: process.env.DTDC_VOLUMETRIC_DIVISOR,
  dtdcWeightRoundingGrams: process.env.DTDC_WEIGHT_ROUNDING_GRAMS,
  dtdcOriginCity: process.env.DTDC_ORIGIN_CITY,
  dtdcOriginState: process.env.DTDC_ORIGIN_STATE,
  dtdcReturnName: process.env.DTDC_RETURN_NAME,
  dtdcReturnPhone: process.env.DTDC_RETURN_PHONE,
  dtdcReturnEmail: process.env.DTDC_RETURN_EMAIL,
  dtdcReturnAddressLine1: process.env.DTDC_RETURN_ADDRESS_LINE_1,
  dtdcReturnAddressLine2: process.env.DTDC_RETURN_ADDRESS_LINE_2,
  dtdcReturnPincode: process.env.DTDC_RETURN_PINCODE,
  dtdcReturnCity: process.env.DTDC_RETURN_CITY,
  dtdcReturnState: process.env.DTDC_RETURN_STATE,
  dtdcLabelCode: process.env.DTDC_LABEL_CODE,
  dtdcLabelFormat: process.env.DTDC_LABEL_FORMAT,
  rapidoLocalServiceablePincodes: [
    ...new Set(
      (process.env.RAPIDO_LOCAL_SERVICEABLE_PINCODES || "")
        .split(",")
        .map((pincode) => pincode.trim())
        .filter(Boolean),
    ),
  ],
  paymentReservationTtlMinutes: Number(process.env.PAYMENT_RESERVATION_TTL_MINUTES || 20),
  uploadDir: path.resolve(
    process.env.VERCEL ? "/tmp" : backendRoot,
    process.env.UPLOAD_DIR || (process.env.VERCEL ? "sgs-uploads" : "uploads"),
  ),
  maxImageSizeMb: Number(process.env.MAX_IMAGE_SIZE_MB || 5),
  maxVideoSizeMb: Number(process.env.MAX_VIDEO_SIZE_MB || 25),
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
};

// Delhivery is optional. These checks never run at startup: they run when a
// Delhivery feature is used, so bad settings disable Delhivery and nothing else.
// Messages never include values.
function validateDelhiveryEnvironment() {
  if (
    !Number.isInteger(env.delhiveryRateCacheTtlSeconds) ||
    env.delhiveryRateCacheTtlSeconds < 0 ||
    env.delhiveryRateCacheTtlSeconds > 300
  ) {
    throw new Error("DELHIVERY_RATE_CACHE_TTL_SECONDS must be an integer from 0 to 300.");
  }
  if (env.nodeEnv === "production") {
    const delhiverySettings = [
      env.delhiveryEnvironment,
      env.delhiveryApiBaseUrl,
      env.delhiveryApiToken,
      env.delhiveryPickupLocation,
      env.delhiveryOriginPincode,
      env.delhiveryWebhookToken,
    ];
    if (delhiverySettings.some(Boolean) && !delhiverySettings.every(Boolean)) {
      throw new Error(
        "Delhivery configuration is incomplete. Set environment, base URL, API token, pickup location, origin pincode, and webhook token together.",
      );
    }
    if (env.delhiveryEnvironment && !["staging", "production"].includes(env.delhiveryEnvironment)) {
      throw new Error("DELHIVERY_ENVIRONMENT must be staging or production.");
    }
    if (env.delhiveryApiBaseUrl) {
      let delhiveryUrl;
      try {
        delhiveryUrl = new URL(env.delhiveryApiBaseUrl);
      } catch {
        throw new Error("DELHIVERY_API_BASE_URL must be a valid HTTPS URL.");
      }
      const expectedHost =
        env.delhiveryEnvironment === "staging"
          ? "staging-express.delhivery.com"
          : "track.delhivery.com";
      if (delhiveryUrl.protocol !== "https:" || delhiveryUrl.hostname !== expectedHost) {
        throw new Error(
          `DELHIVERY_API_BASE_URL must use https://${expectedHost} for the selected environment.`,
        );
      }
      if (
        delhiveryUrl.pathname !== "/" ||
        delhiveryUrl.username ||
        delhiveryUrl.password ||
        delhiveryUrl.search ||
        delhiveryUrl.hash
      ) {
        throw new Error("DELHIVERY_API_BASE_URL must be an origin without credentials, path, query, or fragment.");
      }
    }
    if (env.delhiveryWebhookToken && env.delhiveryWebhookToken.length < 32) {
      throw new Error("DELHIVERY_WEBHOOK_TOKEN must contain at least 32 characters.");
    }
    if (
      env.delhiveryWebhookAuthHeader &&
      !/^[a-z0-9-]+$/i.test(env.delhiveryWebhookAuthHeader)
    ) {
      throw new Error("DELHIVERY_WEBHOOK_AUTH_HEADER must be a valid HTTP header name.");
    }
    if (env.delhiveryOriginPincode && !/^\d{6}$/.test(env.delhiveryOriginPincode)) {
      throw new Error("DELHIVERY_ORIGIN_PINCODE must be a six-digit pincode.");
    }
  }
}

const DELHIVERY_REQUIRED_SETTINGS = {
  DELHIVERY_ENVIRONMENT: "delhiveryEnvironment",
  DELHIVERY_API_BASE_URL: "delhiveryApiBaseUrl",
  DELHIVERY_API_TOKEN: "delhiveryApiToken",
  DELHIVERY_PICKUP_LOCATION: "delhiveryPickupLocation",
  DELHIVERY_ORIGIN_PINCODE: "delhiveryOriginPincode",
  DELHIVERY_WEBHOOK_TOKEN: "delhiveryWebhookToken",
};

// Safe to publish or log: variable names and rule descriptions, never values.
function getDelhiveryStatus() {
  const missing = Object.keys(DELHIVERY_REQUIRED_SETTINGS)
    .filter((name) => !env[DELHIVERY_REQUIRED_SETTINGS[name]]);
  let reason = null;
  try {
    validateDelhiveryEnvironment();
  } catch (error) {
    reason = error.message;
  }
  const noneSet = missing.length === Object.keys(DELHIVERY_REQUIRED_SETTINGS).length;
  let status = "configured";
  if (missing.length) status = noneSet ? "not_configured" : "incomplete";
  else if (reason) status = "invalid";
  return { status, missing, reason };
}

const EMAIL_ADDRESS_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

// Resend is the only supported email provider. Returns { configured, problems };
// `problems` are clear, secret-free messages. Missing credentials are reported
// here and enforced by validateEnvironment (fatal in production).
function checkEmailConfiguration(config = env) {
  const problems = [];
  if (config.emailProvider !== "resend") {
    problems.push('EMAIL_PROVIDER must be "resend". SMTP is no longer supported.');
  }
  if (!config.resendApiKey) problems.push("RESEND_API_KEY is required when EMAIL_PROVIDER is resend.");
  if (!config.resendFromEmail) {
    problems.push("RESEND_FROM_EMAIL is required when EMAIL_PROVIDER is resend.");
  }
  const invalid = [];
  if (config.resendFromEmail && !EMAIL_ADDRESS_PATTERN.test(config.resendFromEmail)) {
    invalid.push("RESEND_FROM_EMAIL must be a plain email address such as orders@your-domain.com.");
  }
  if (config.resendReplyTo && !EMAIL_ADDRESS_PATTERN.test(config.resendReplyTo)) {
    invalid.push("RESEND_REPLY_TO must be a plain email address.");
  }
  return {
    configured: problems.length === 0 && invalid.length === 0,
    missing: problems,
    invalid,
  };
}

function validateEnvironment({ requireDatabase = true } = {}) {
  if (!env.nodeEnv) {
    throw new Error("NODE_ENV is required. Add it to the backend .env file.");
  }
  if (
    !process.env.VERCEL &&
    (!Number.isInteger(env.port) || env.port < 1 || env.port > 65535)
  ) {
    throw new Error("PORT must be a valid TCP port in the backend .env file.");
  }
  if (!env.frontendUrls.length) {
    throw new Error("FRONTEND_URL is required. Add it to the backend .env file.");
  }
  for (const frontendUrl of env.frontendUrls) {
    try {
      const parsedUrl = new URL(frontendUrl);
      if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error();
    } catch {
      throw new Error("FRONTEND_URL must contain valid HTTP or HTTPS origins.");
    }
  }
  if (!Number.isFinite(env.maxImageSizeMb) || env.maxImageSizeMb <= 0) {
    throw new Error("MAX_IMAGE_SIZE_MB must be a positive number.");
  }
  if (!Number.isFinite(env.maxVideoSizeMb) || env.maxVideoSizeMb <= 0) {
    throw new Error("MAX_VIDEO_SIZE_MB must be a positive number.");
  }
  if (
    !Number.isInteger(env.delhiveryDiagnosticsRetentionDays) ||
    env.delhiveryDiagnosticsRetentionDays < 1 ||
    env.delhiveryDiagnosticsRetentionDays > 3650
  ) {
    throw new Error(
      "DELHIVERY_DIAGNOSTICS_RETENTION_DAYS must be an integer from 1 to 3650.",
    );
  }
  if (requireDatabase && !env.databaseUrl) {
    throw new Error("DATABASE_URL is required. Add it to the backend .env file.");
  }
  if (!env.jwtSecret) {
    throw new Error("JWT_SECRET is required. Add it to the backend .env file.");
  }
  if (env.jwtSecret.length < 32) {
    throw new Error("JWT_SECRET must contain at least 32 characters.");
  }
  if (!env.jwtExpiresIn) {
    throw new Error("JWT_EXPIRES_IN is required. Add it to the backend .env file.");
  }
  if (
    !Number.isInteger(env.paymentReservationTtlMinutes) ||
    env.paymentReservationTtlMinutes < 5 ||
    env.paymentReservationTtlMinutes > 60
  ) {
    throw new Error("PAYMENT_RESERVATION_TTL_MINUTES must be an integer from 5 to 60.");
  }
  if (
    env.dtdcOriginPincode &&
    !/^\d{6}$/.test(env.dtdcOriginPincode.trim())
  ) {
    throw new Error("DTDC_ORIGIN_PINCODE must be a six-digit pincode.");
  }
  if (
    env.dtdcTrackingTokenRefreshSeconds !== null &&
    (!Number.isFinite(env.dtdcTrackingTokenRefreshSeconds) ||
      env.dtdcTrackingTokenRefreshSeconds < 60 ||
      env.dtdcTrackingTokenRefreshSeconds > 86400)
  ) {
    throw new Error(
      "DTDC_TRACKING_TOKEN_REFRESH_SECONDS must be an integer from 60 to 86400.",
    );
  }
  if (
    env.dtdcEnvironment &&
    !["staging", "production"].includes(env.dtdcEnvironment.trim().toLowerCase())
  ) {
    throw new Error("DTDC_ENVIRONMENT must be staging or production.");
  }
  if (
    env.rapidoLocalServiceablePincodes.some(
      (pincode) => !/^\d{6}$/.test(pincode),
    )
  ) {
    throw new Error(
      "RAPIDO_LOCAL_SERVICEABLE_PINCODES must contain only six-digit pincodes separated by commas.",
    );
  }
  if (env.nodeEnv === "production") {
    if (!process.env.VERCEL) {
      const uploadDirSetting = process.env.UPLOAD_DIR?.trim();
      const relativeUploadPath = path.relative(backendRoot, env.uploadDir);
      if (
        !uploadDirSetting ||
        !path.isAbsolute(uploadDirSetting) ||
        relativeUploadPath === "" ||
        (!relativeUploadPath.startsWith(`..${path.sep}`) &&
          relativeUploadPath !== ".." &&
          !path.isAbsolute(relativeUploadPath))
      ) {
        throw new Error(
          "Production UPLOAD_DIR must be an absolute persistent directory outside the backend application directory.",
        );
      }
    }
    if (!env.cookieSecure) {
      throw new Error("COOKIE_SECURE must be true in production.");
    }
    if (env.frontendUrls.some((url) => new URL(url).protocol !== "https:")) {
      throw new Error("FRONTEND_URL must use HTTPS in production.");
    }
    if (!env.razorpayKeyId || !env.razorpayKeySecret || !env.razorpayWebhookSecret) {
      throw new Error(
        "RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, and RAZORPAY_WEBHOOK_SECRET are required in production.",
      );
    }
    if (!env.razorpayKeyId.startsWith("rzp_live_")) {
      throw new Error("Production must use a live Razorpay key ID.");
    }
  }

  // A wrong provider or a malformed address is a configuration mistake in every
  // environment. Missing credentials stop a production start (Resend must be
  // configured before going live); in development they only leave email unsent.
  const email = checkEmailConfiguration();
  if (email.invalid.length) throw new Error(email.invalid[0]);
  if (env.emailProvider !== "resend") throw new Error(email.missing[0]);
  if (!email.configured) {
    if (env.nodeEnv === "production") throw new Error(email.missing.join(" "));
    console.warn(`Email delivery is not configured: ${email.missing.join(" ")}`);
  }

  return env;
}

module.exports = {
  env,
  validateEnvironment,
  checkEmailConfiguration,
  validateDelhiveryEnvironment,
  getDelhiveryStatus,
};