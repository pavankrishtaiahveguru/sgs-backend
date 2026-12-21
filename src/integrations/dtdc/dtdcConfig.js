const AppError = require("../../utils/appError");
const { env } = require("../../config/env");

function isConfiguredUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

// Base URLs from the DTDC API documents. The booking, label and cancellation
// APIs share one host and one api-key; tracking is a separate host with its own
// token flow. Explicit DTDC_*_API_BASE_URL variables still take precedence.
// The cancellation PDF lists http:// for production; the HTTPS route is served
// by the same host, so HTTPS is used and plain http is never accepted.
const DEFAULT_BASE_URLS = Object.freeze({
  staging: {
    api: "https://alphademodashboardapi.shipsy.io",
    tracking: "https://dtdcstagingapi.dtdc.com",
  },
  production: {
    api: "https://pxapi.dtdc.in",
    tracking: "https://blktracksvc.dtdc.com",
  },
});

// The staging and production tracking hosts use different route prefixes.
const TRACKING_REQUEST_PATHS = Object.freeze({
  staging: "dtdc-tracking-api/dtdc-api/rest/JSONCnTrk/getTrackDetails",
  production: "dtdc-api/rest/JSONCnTrk/getTrackDetails",
});

const SUPPORTED_LABEL_CODES = Object.freeze([
  "SHIP_LABEL_A4",
  "SHIP_LABEL_A6",
  "SHIP_LABEL_POD",
  "SHIP_LABEL_4X6",
  "ROUTE_LABEL_A4",
  "ROUTE_LABEL_4X4",
  "ADDR_LABEL_A4",
  "ADDR_LABEL_4X2",
  "INVOICE",
]);
const SUPPORTED_LABEL_FORMATS = Object.freeze(["pdf", "base64"]);

function getDtdcConfig() {
  const environment = String(env.dtdcEnvironment || "").trim().toLowerCase();
  const defaults = DEFAULT_BASE_URLS[environment] || { api: undefined, tracking: undefined };
  return {
    environment,
    orderApiBaseUrl: env.dtdcOrderApiBaseUrl || defaults.api,
    labelApiBaseUrl: env.dtdcLabelApiBaseUrl || defaults.api,
    cancellationApiBaseUrl: env.dtdcCancellationApiBaseUrl || defaults.api,
    // ePOD and pincode are not part of the documented API set: no default.
    epodApiBaseUrl: env.dtdcEpodApiBaseUrl,
    trackingApiBaseUrl: env.dtdcTrackingApiBaseUrl || defaults.tracking,
    pincodeApiBaseUrl: env.dtdcPincodeApiBaseUrl,
    apiKey: env.dtdcApiKey,
    customerCode: env.dtdcCustomerCode,
    username: env.dtdcUsername,
    password: env.dtdcPassword,
    trackingToken: env.dtdcTrackingToken,
    trackingTokenRefreshSeconds: env.dtdcTrackingTokenRefreshSeconds,
    standardServiceTypeId: env.dtdcStandardServiceTypeId,
    defaultLoadType: env.dtdcDefaultLoadType || "NON-DOCUMENT",
    defaultConsignmentType: env.dtdcDefaultConsignmentType || "Forward",
    commodityId: env.dtdcCommodityId,
    origin: {
      name: env.dtdcOriginName,
      phone: env.dtdcOriginPhone,
      alternate_phone: env.dtdcOriginAlternatePhone,
      email: env.dtdcOriginEmail,
      address_line_1: env.dtdcOriginAddressLine1,
      address_line_2: env.dtdcOriginAddressLine2,
      pincode: env.dtdcOriginPincode,
      city: env.dtdcOriginCity,
      state: env.dtdcOriginState,
    },
    returnAddress: {
      name: env.dtdcReturnName,
      phone: env.dtdcReturnPhone,
      email: env.dtdcReturnEmail,
      address_line_1: env.dtdcReturnAddressLine1,
      address_line_2: env.dtdcReturnAddressLine2,
      pincode: env.dtdcReturnPincode,
      city_name: env.dtdcReturnCity,
      state_name: env.dtdcReturnState,
    },
    labelCode: env.dtdcLabelCode || "SHIP_LABEL_4X6",
    labelFormat: String(env.dtdcLabelFormat || "pdf").trim().toLowerCase(),
  };
}

function getTrackingRequestPath(config) {
  return TRACKING_REQUEST_PATHS[config.environment] || TRACKING_REQUEST_PATHS.production;
}

// Label code/format are validated against the documented values before any
// request is sent.
function assertLabelConfigured(config) {
  assertDtdcEnvironment(config);
  if (!isConfiguredUrl(config.labelApiBaseUrl) || !config.apiKey) {
    throw new AppError("DTDC label integration is not configured.", 503);
  }
  if (!SUPPORTED_LABEL_CODES.includes(config.labelCode)) {
    throw new AppError("DTDC_LABEL_CODE is not a supported DTDC label code.", 503);
  }
  if (!SUPPORTED_LABEL_FORMATS.includes(config.labelFormat)) {
    throw new AppError("DTDC_LABEL_FORMAT must be pdf or base64.", 503);
  }
}

function assertCancellationConfigured(config) {
  assertDtdcEnvironment(config);
  if (
    !isConfiguredUrl(config.cancellationApiBaseUrl) ||
    !config.apiKey ||
    !config.customerCode
  ) {
    throw new AppError("DTDC cancellation is not configured.", 503);
  }
}

function assertDtdcEnvironment(config) {
  if (!["staging", "production"].includes(config.environment)) {
    throw new AppError("DTDC environment is not configured.", 503);
  }
}

// A DTDC service type id as DTDC documents them is a short label or code
// (for example with spaces or digits). Anything blank, over-long or containing
// control or markup characters is rejected before any request is made.
function isValidServiceTypeId(value) {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    /^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,49}$/.test(value)
  );
}

function assertBookingConfigured(config) {
  assertDtdcEnvironment(config);
  if (!isValidServiceTypeId(config.standardServiceTypeId)) {
    throw new AppError(
      "DTDC Standard service type is not configured. Set DTDC_STANDARD_SERVICE_TYPE_ID to the value DTDC supplied.",
      503,
    );
  }
  if (
    !isConfiguredUrl(config.orderApiBaseUrl) ||
    !config.apiKey ||
    !config.customerCode ||
    !config.commodityId ||
    !config.origin.name ||
    !config.origin.phone ||
    !config.origin.address_line_1 ||
    !config.origin.pincode ||
    !config.origin.city ||
    !config.origin.state
  ) {
    throw new AppError("DTDC booking is not configured on the server.", 503);
  }
}

function assertTrackingConfigured(config) {
  assertDtdcEnvironment(config);
  if (
    !isConfiguredUrl(config.trackingApiBaseUrl) ||
    (
      !config.trackingToken &&
      (!config.username || !config.password)
    )
  ) {
    throw new AppError("DTDC tracking is not configured on the server.", 503);
  }
}

// Names of the missing variables only, never values.
function getMissingDtdcSettings(config = getDtdcConfig()) {
  const missing = [];
  if (!["staging", "production"].includes(config.environment)) {
    missing.push("DTDC_ENVIRONMENT");
  }
  const apiKeyServices = {
    booking: [
      ["DTDC_API_KEY", config.apiKey],
      ["DTDC_CUSTOMER_CODE", config.customerCode],
      ["DTDC_STANDARD_SERVICE_TYPE_ID", isValidServiceTypeId(config.standardServiceTypeId) ? "set" : ""],
      ["DTDC_COMMODITY_ID", config.commodityId],
      ["DTDC_ORIGIN_NAME", config.origin.name],
      ["DTDC_ORIGIN_PHONE", config.origin.phone],
      ["DTDC_ORIGIN_ADDRESS_LINE_1", config.origin.address_line_1],
      ["DTDC_ORIGIN_PINCODE", config.origin.pincode],
      ["DTDC_ORIGIN_CITY", config.origin.city],
      ["DTDC_ORIGIN_STATE", config.origin.state],
      ["DTDC_RETURN_NAME", config.returnAddress.name],
      ["DTDC_RETURN_PHONE", config.returnAddress.phone],
      ["DTDC_RETURN_ADDRESS_LINE_1", config.returnAddress.address_line_1],
      ["DTDC_RETURN_PINCODE", config.returnAddress.pincode],
      ["DTDC_RETURN_CITY", config.returnAddress.city_name],
      ["DTDC_RETURN_STATE", config.returnAddress.state_name],
    ],
  };
  for (const [name, value] of apiKeyServices.booking) {
    if (!value) missing.push(name);
  }
  return missing;
}

function getMissingTrackingSettings(config = getDtdcConfig()) {
  const missing = [];
  if (!config.trackingToken) {
    if (!config.username) missing.push("DTDC_USERNAME");
    if (!config.password) missing.push("DTDC_PASSWORD");
  }
  return missing;
}

function getDtdcStatus() {
  const config = getDtdcConfig();
  const trackingMissing = getMissingTrackingSettings(config);
  return {
    environment: config.environment || null,
    missing_settings: getMissingDtdcSettings(config),
    tracking_missing_settings: trackingMissing,
    // Tracking uses a separate username/password -> token flow and is the only
    // service that cannot run on the shared api-key.
    tracking_requires_separate_credentials: true,
    tracking_credentials_present: trackingMissing.length === 0,
    standard_service_configured: isValidServiceTypeId(config.standardServiceTypeId),
    booking_configured: Boolean(
      isConfiguredUrl(config.orderApiBaseUrl) &&
      config.apiKey &&
      config.customerCode &&
      isValidServiceTypeId(config.standardServiceTypeId) &&
      config.commodityId,
    ),
    pincode_configured: isConfiguredUrl(config.pincodeApiBaseUrl),
    label_configured:
      isConfiguredUrl(config.labelApiBaseUrl) &&
      Boolean(config.apiKey) &&
      SUPPORTED_LABEL_CODES.includes(config.labelCode) &&
      SUPPORTED_LABEL_FORMATS.includes(config.labelFormat),
    cancellation_configured:
      isConfiguredUrl(config.cancellationApiBaseUrl) &&
      Boolean(config.apiKey) &&
      Boolean(config.customerCode),
    tracking_configured:
      isConfiguredUrl(config.trackingApiBaseUrl) &&
      (
        Boolean(config.trackingToken) ||
        (Boolean(config.username) && Boolean(config.password))
      ),
    epod_configured: isConfiguredUrl(config.epodApiBaseUrl) && Boolean(config.apiKey),
  };
}

module.exports = {
  getDtdcConfig,
  assertDtdcEnvironment,
  assertBookingConfigured,
  assertTrackingConfigured,
  assertLabelConfigured,
  isValidServiceTypeId,
  assertCancellationConfigured,
  getDtdcStatus,
  getMissingDtdcSettings,
  getTrackingRequestPath,
  isConfiguredUrl,
  DEFAULT_BASE_URLS,
  SUPPORTED_LABEL_CODES,
};
