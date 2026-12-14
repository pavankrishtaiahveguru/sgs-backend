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

function getDtdcConfig() {
  const environment = String(env.dtdcEnvironment || "").trim().toLowerCase();
  return {
    environment,
    orderApiBaseUrl: env.dtdcOrderApiBaseUrl,
    labelApiBaseUrl: env.dtdcLabelApiBaseUrl,
    cancellationApiBaseUrl: env.dtdcCancellationApiBaseUrl,
    epodApiBaseUrl: env.dtdcEpodApiBaseUrl,
    trackingApiBaseUrl: env.dtdcTrackingApiBaseUrl,
    pincodeApiBaseUrl: env.dtdcPincodeApiBaseUrl,
    apiKey: env.dtdcApiKey,
    customerCode: env.dtdcCustomerCode,
    username: env.dtdcUsername,
    password: env.dtdcPassword,
    trackingToken: env.dtdcTrackingToken,
    trackingTokenRefreshSeconds: env.dtdcTrackingTokenRefreshSeconds,
    defaultServiceTypeId: env.dtdcDefaultServiceTypeId,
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
    labelFormat: env.dtdcLabelFormat || "pdf",
  };
}

function assertDtdcEnvironment(config) {
  if (!["staging", "production"].includes(config.environment)) {
    throw new AppError("DTDC environment is not configured.", 503);
  }
}

function assertBookingConfigured(config) {
  assertDtdcEnvironment(config);
  if (
    !isConfiguredUrl(config.orderApiBaseUrl) ||
    !config.apiKey ||
    !config.customerCode ||
    !config.defaultServiceTypeId ||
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

function getDtdcStatus() {
  const config = getDtdcConfig();
  return {
    environment: config.environment || null,
    booking_configured: Boolean(
      isConfiguredUrl(config.orderApiBaseUrl) &&
      config.apiKey &&
      config.customerCode &&
      config.defaultServiceTypeId &&
      config.commodityId,
    ),
    pincode_configured: isConfiguredUrl(config.pincodeApiBaseUrl),
    label_configured: isConfiguredUrl(config.labelApiBaseUrl) && Boolean(config.apiKey),
    cancellation_configured:
      isConfiguredUrl(config.cancellationApiBaseUrl) && Boolean(config.apiKey),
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
  getDtdcStatus,
  isConfiguredUrl,
};
