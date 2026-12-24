const { createHash, randomUUID, timingSafeEqual } = require("node:crypto");
const AppError = require("../utils/appError");
const { assertOrderCarrier } = require("../utils/orderCarrier");
const { env } = require("../config/env");
const orderTrackingRepository = require("../repositories/orderTrackingRepository");
const { parseScanPush } = require("./delhiveryTracking");
const { getDefaultDelhiveryClient } = require("./delhiveryClient");
const { recordOperation } = require("./delhiveryDiagnosticsService");
const { sanitizePayload } = require("../utils/delhiveryDiagnosticsSanitizer");
const {
  classifyManifestResponse,
  pickupReference,
  isDefinitiveRefusal,
} = require("./delhiveryResponses");

const UUID_PATTERN = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const PICKUP_OUTCOMES = ["BOOKED", "NOT_BOOKED", "COMPLETED"];

const ONLINE_PAYMENT_METHODS = new Set([
  "RAZORPAY",
  "CARD",
  "NETBANKING",
  "WALLET",
  "UPI",
  "EMI",
  "PAYLATER",
  "BANK_TRANSFER",
  "CARDLESS_EMI",
  "NACH",
  "EMANDATE",
  "UPI_QR",
]);

function getPincode(address) {
  const pincode = String(address?.postal_code || "").trim();
  if (!/^\d{6}$/.test(pincode)) {
    throw new AppError("The order does not have a valid six-digit delivery pincode.", 400);
  }
  return pincode;
}

function verifyServiceability(response, pincode, paymentMode = "Prepaid") {
  if (!response || !Array.isArray(response.delivery_codes)) {
    throw new AppError("Delhivery returned an unrecognized serviceability response.", 502);
  }
  const record = response.delivery_codes.find(
    (item) => String(item?.postal_code?.pin ?? "") === pincode,
  );
  if (!record?.postal_code) {
    return { serviceable: false, pincode, reason: "Pincode is not serviceable." };
  }
  const postalCode = record.postal_code;
  const paymentFlag = paymentMode === "COD" ? postalCode.cod : postalCode.pre_paid;
  const serviceable =
    String(paymentFlag || "").toUpperCase() === "Y" &&
    String(postalCode.remarks || "").trim() === "";
  return {
    serviceable,
    pincode,
    city: postalCode.city || null,
    state: postalCode.state_code || null,
    reason: serviceable
      ? null
      : postalCode.remarks || `${paymentMode} service is unavailable for this pincode.`,
  };
}

function verifyPrepaidServiceability(response, pincode) {
  return verifyServiceability(response, pincode, "Prepaid");
}

function getPackageWeightGrams(order) {
  const rawWeight = order.package_weight_grams;
  const packageWeightGrams =
    typeof rawWeight === "number"
      ? rawWeight
      : typeof rawWeight === "string" && rawWeight.trim()
        ? Number(rawWeight)
        : NaN;
  if (!Number.isFinite(packageWeightGrams) || packageWeightGrams <= 0) {
    throw new AppError(
      "The order does not have a valid stored shipment weight in grams.",
      400,
    );
  }
  return packageWeightGrams;
}

function resolveManifestPaymentMode(order) {
  const paymentMethod = String(order.payment_method || "").trim().toUpperCase();
  const explicitMode = String(order.payment_mode || "").trim().toUpperCase();
  if (paymentMethod === "COD" || explicitMode === "COD") {
    throw new AppError("Cash on Delivery is not supported for SGS shipments.", 409);
  }
  if (explicitMode === "PICKUP") return "Pickup";
  if (explicitMode === "REPL") return "REPL";
  if (explicitMode && explicitMode !== "PREPAID") {
    throw new AppError("The order payment mode is not supported for Delhivery.", 409);
  }
  if (!ONLINE_PAYMENT_METHODS.has(paymentMethod)) {
    throw new AppError("The order payment method is not supported for Delhivery.", 409);
  }
  return "Prepaid";
}

function prepareManifestPayload(order, pickupLocation = env.delhiveryPickupLocation) {
  const packageWeightGrams = getPackageWeightGrams(order);
  const address = order.shipping_address || {};
  const name = String(
    address.recipient_name || order.customer_name || "",
  ).trim();
  const phone = String(
    address.mobile || order.customer_mobile || "",
  ).replace(/[^\d+]/g, "");
  const addressLine = [
    address.address_line_1,
    address.address_line_2,
  ].filter(Boolean).join(", ").trim();
  const pincode = getPincode(address);
  const city = String(address.city || "").trim();
  const state = String(address.state || "").trim();
  const country = String(address.country || "India").trim();
  const description = (order.items || [])
    .map((item) => `${item.product_name}${item.variant_name ? ` (${item.variant_name})` : ""} x${item.quantity}`)
    .join(", ")
    .slice(0, 1000);
  const quantity = (order.items || []).reduce(
    (total, item) => total + Number(item.quantity || 0),
    0,
  );
  const totalAmount = Number(order.total_amount);

  if (!name || name.length > 120) {
    throw new AppError("The delivery recipient name is missing or invalid.", 400);
  }
  if (!/^(?:\+?91)?[6-9]\d{9}$/.test(phone)) {
    throw new AppError("The delivery phone number is missing or invalid.", 400);
  }
  if (!addressLine || addressLine.length > 250) {
    throw new AppError("The delivery address is missing or too long.", 400);
  }
  if (!city || !state || !country || !description || quantity < 1) {
    throw new AppError("The order is missing required shipment information.", 400);
  }
  if (!order.order_number || String(order.order_number).length > 50) {
    throw new AppError("The SGS order reference is missing or exceeds Delhivery's 50-character limit.", 400);
  }
  if (!Number.isFinite(totalAmount) || totalAmount < 0) {
    throw new AppError("The order total is invalid for shipment creation.", 400);
  }
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw new AppError("The order item quantity is invalid for shipment creation.", 400);
  }
  if (!pickupLocation) {
    throw new AppError("The Delhivery pickup location is not configured.", 503);
  }

  const shipment = {
    name,
    add: addressLine,
    pin: pincode,
    city,
    state,
    country,
    phone,
    order: order.order_number,
    payment_mode: resolveManifestPaymentMode(order),
    products_desc: description,
    total_amount: totalAmount.toFixed(2),
    quantity: String(quantity),
    weight: packageWeightGrams,
    waybill: "",
    shipping_mode: "Surface",
  };
  return {
    diagnosticMetadata: {
      shipment_id: order.shipment_id || null,
      internal_field: "package_weight_grams",
      internal_package_weight_grams: packageWeightGrams,
      internal_package_weight_unit: "g",
      provider_weight_field: "weight",
      provider_weight_value: packageWeightGrams,
      provider_weight_unit: "gms",
      provider_weight_contract: "confirmed",
    },
    payload: {
      pickup_location: { name: pickupLocation },
      shipments: [shipment],
    },
  };
}

function buildManifestPayload(order, pickupLocation = env.delhiveryPickupLocation) {
  return prepareManifestPayload(order, pickupLocation).payload;
}

function extractCarrierField(value, targetKey) {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    const matches = value
      .map((item) => extractCarrierField(item, targetKey))
      .filter(Boolean);
    return matches.length === 1 ? matches[0] : null;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key.toLowerCase() === targetKey.toLowerCase() && typeof item === "string" && item.trim()) {
      return item.trim();
    }
  }
  const matches = Object.values(value)
    .map((item) => extractCarrierField(item, targetKey))
    .filter(Boolean);
  return matches.length === 1 ? matches[0] : null;
}

function extractLabelUrl(value) {
  if (!value || typeof value !== "object") return null;
  const values = Array.isArray(value) ? value : Object.values(value);
  for (const item of values) {
    if (typeof item === "string" && /^https:\/\//i.test(item)) {
      try {
        const url = new URL(item);
        if (
          url.hostname === "amazonaws.com" ||
          url.hostname.endsWith(".amazonaws.com")
        ) {
          return url.toString();
        }
      } catch {
        continue;
      }
    }
    const nested = extractLabelUrl(item);
    if (nested) return nested;
  }
  return null;
}

function safeHeaderEquals(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected) {
    return false;
  }
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function fingerprintPayload(payload) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

async function reconcileUnmatchedEvents(awb, context = {}) {
  const startedAt = Date.now();
  try {
    const unmatchedEvents = await orderTrackingRepository.getUnmatchedEventsByAwb(awb);
    let reconciledEventCount = 0;
    for (const unmatched of unmatchedEvents) {
      const event = parseScanPush(unmatched.raw_payload);
      if (!event || event.awb !== awb) continue;
      const applied = await orderTrackingRepository.applyTrackingEvent(event);
      if (applied.matched) {
        await orderTrackingRepository.markUnmatchedEventReconciled(unmatched.id);
        if (!applied.duplicate) reconciledEventCount += 1;
      }
    }
    await recordOperation({
      operationName: "UNMATCHED_EVENT_RECONCILIATION",
      ...context,
      endpointPath: "internal/shipment/unmatched-event-reconciliation",
      httpMethod: "INTERNAL",
      requestPayload: { awb, unmatchedEventCount: unmatchedEvents.length },
      responsePayload: { reconciledEventCount },
      success: true,
      durationMs: Date.now() - startedAt,
    });
    return reconciledEventCount;
  } catch (error) {
    await recordOperation({
      operationName: "UNMATCHED_EVENT_RECONCILIATION",
      ...context,
      endpointPath: "internal/shipment/unmatched-event-reconciliation",
      httpMethod: "INTERNAL",
      requestPayload: { awb },
      success: false,
      errorCode: error.code || "RECONCILIATION_FAILED",
      errorMessage: error.message,
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
}

const DELHIVERY_SURFACE_SERVICE = "DELHIVERY_SURFACE";
const MAX_LABEL_BYTES = 5 * 1024 * 1024;
const LABEL_TIMEOUT_MS = 15_000;

// Orders created before the carrier columns existed have no stored service and
// only ever used Delhivery Surface. Any other stored service is refused.
function assertSurfaceService(order) {
  if (
    order.shipping_service &&
    order.shipping_service !== "STANDARD" &&
    order.shipping_service !== DELHIVERY_SURFACE_SERVICE
  ) {
    throw new AppError(
      "This order was not placed with Delhivery Surface; a Delhivery Surface shipment cannot be created for it.",
      409,
    );
  }
}

function rateFailureReason(error) {
  if ([401, 403].includes(error?.providerStatus)) {
    return "Delhivery rejected the rate request for this store's account.";
  }
  if (error?.statusCode === 504) return "The Delhivery rate request timed out.";
  if (error?.providerStatus >= 500) return "Delhivery's rate service is temporarily unavailable.";
  return "The Delhivery shipping charge could not be retrieved.";
}

// Surface (md=S) shipping charge for the order's stored package weight. This is
// Delhivery's approximate charge; it never blocks on a guess.
async function fetchShippingRate(client, { order, pincode, requestContext }) {
  const origin = String(env.delhiveryOriginPincode || "").trim();
  if (!/^\d{6}$/.test(origin)) {
    return { available: false, amount: null, reason: "The Delhivery origin pincode is not configured." };
  }
  let weightGrams;
  try {
    weightGrams = getPackageWeightGrams(order);
  } catch (error) {
    return { available: false, amount: null, reason: error.message };
  }
  // Lazy: delhiveryQuoteService imports this module.
  const { parseShippingCharge } = require("./delhiveryQuoteService");
  try {
    const paise = parseShippingCharge(
      await client.getShippingCharges(
        {
          mode: "S",
          weightGrams: Math.ceil(weightGrams),
          originPincode: origin,
          destinationPincode: pincode,
          status: "Delivered",
        },
        requestContext,
      ),
    );
    if (paise === null) {
      return { available: false, amount: null, reason: "Delhivery returned an invalid shipping rate." };
    }
    return { available: true, amount: (paise / 100).toFixed(2), reason: null };
  } catch (error) {
    return { available: false, amount: null, reason: rateFailureReason(error) };
  }
}

// `includeRate: false` (used while booking) skips the rate lookup: booking needs
// serviceability, the rate is only for the admin's pre-booking check.
async function checkOrderServiceability(
  orderId,
  client = getDefaultDelhiveryClient(),
  context = {},
  { includeRate = true } = {},
) {
  const order = await orderTrackingRepository.getShipmentOrder(orderId);
  if (!order) throw new AppError("Order not found.", 404);
  assertOrderCarrier(order, "DELHIVERY");
  assertSurfaceService(order);
  if (!env.delhiveryPickupLocation) {
    throw new AppError("The Delhivery pickup location is not configured.", 503);
  }
  const pincode = getPincode(order.shipping_address);
  const requestContext = {
    requestId: context.requestId,
    orderId: order.id,
    orderNumber: order.order_number,
  };
  const response = await client.checkPincode(pincode, requestContext);
  try {
    const serviceability = verifyPrepaidServiceability(response, pincode);
    const result = {
      ...serviceability,
      pickup_location_configured: Boolean(env.delhiveryPickupLocation),
      pickup_location: env.delhiveryPickupLocation || null,
    };
    if (!includeRate) return result;
    // Everything the booking needs, reported before the admin clicks Create.
    let packageWeightGrams = null;
    let weightProblem = null;
    try {
      packageWeightGrams = getPackageWeightGrams(order);
    } catch (error) {
      weightProblem = error.message;
    }
    const rate = serviceability.serviceable
      ? await fetchShippingRate(client, { order, pincode, requestContext })
      : { available: false, amount: null, reason: "Shipping charge is not requested for an unserviceable pincode." };
    const blockers = [];
    if (!serviceability.serviceable) blockers.push(serviceability.reason || "Prepaid service is unavailable for this pincode.");
    if (weightProblem) blockers.push(weightProblem);
    if (serviceability.serviceable && !rate.available) blockers.push(rate.reason);
    return {
      ...result,
      shipping_mode: "Surface",
      package_weight_grams: packageWeightGrams,
      rate: { ...rate, currency: "INR", weight_grams: packageWeightGrams, approximate: true },
      ready_to_book: blockers.length === 0,
      blockers,
    };
  } catch (error) {
    await recordOperation({
      operationName: "SERVICEABILITY_RESPONSE_VALIDATION",
      ...requestContext,
      httpMethod: "INTERNAL",
      endpointPath: "internal/serviceability/response-validation",
      requestPayload: { pincode },
      responsePayload: response,
      success: false,
      errorCode: "UNEXPECTED_PROVIDER_RESPONSE",
      errorMessage: error.message,
      durationMs: 0,
    });
    throw error;
  }
}

async function createOrderShipment(orderId, client = getDefaultDelhiveryClient()) {
  const order = await orderTrackingRepository.getShipmentOrder(orderId);
  if (!order) throw new AppError("Order not found.", 404);
  assertOrderCarrier(order, "DELHIVERY");
  assertSurfaceService(order);
  if (order.payment_status !== "PAID") {
    throw new AppError("A Delhivery shipment can only be created for a paid order.", 409);
  }
  const { payload, diagnosticMetadata } = prepareManifestPayload(order);
  if (!["CONFIRMED", "PROCESSING"].includes(order.shipping_status)) {
    throw new AppError("This order is not eligible for shipment creation.", 409);
  }
  const requestContext = {
    requestId: randomUUID(),
    orderId: order.id,
    orderNumber: order.order_number,
  };
  const serviceability = await checkOrderServiceability(
    orderId,
    client,
    requestContext,
    { includeRate: false },
  );
  if (!serviceability.serviceable) {
    throw new AppError(
      serviceability.reason || "Delhivery does not service this prepaid destination.",
      422,
    );
  }

  const attempt = await orderTrackingRepository.reserveShipmentCreation(
    orderId,
    fingerprintPayload(payload),
  );
  let result;
  try {
    result = await client.createManifest(payload, {
      ...requestContext,
      shipmentId: attempt.id,
      diagnosticMetadata: {
        ...diagnosticMetadata,
        shipment_id: attempt.id,
      },
    });
  } catch (error) {
    const detail = error.message || "Delhivery did not confirm the shipment result.";
    const metadata = { http_status: error.providerStatus || null };
    if (isDefinitiveRefusal(error)) {
      await orderTrackingRepository.markShipmentFailed(attempt.id, detail, metadata);
      throw new AppError(`Delhivery rejected the shipment request: ${detail}`, 422);
    }
    await orderTrackingRepository.markShipmentOutcomeUnknown(attempt.id, detail, metadata);
    throw new AppError(
      "Delhivery did not confirm whether it created the shipment. Check the Delhivery panel and reconcile it before retrying.",
      error.statusCode === 504 ? 504 : 502,
    );
  }

  const { outcome, awb, detail } = classifyManifestResponse(result, order.order_number);
  const metadata = { manifest_response: sanitizePayload(result) };
  await recordOperation({
    operationName: "AWB_EXTRACTION",
    ...requestContext,
    httpMethod: "INTERNAL",
    endpointPath: "internal/shipment/awb-extraction",
    requestPayload: { operation: "SHIPMENT_MANIFEST" },
    responsePayload: awb ? { waybill: awb } : result,
    success: outcome === "CREATED",
    errorCode: outcome === "CREATED" ? null : `MANIFEST_${outcome}`,
    errorMessage: detail,
    durationMs: 0,
  });
  if (outcome === "REJECTED") {
    await orderTrackingRepository.markShipmentFailed(attempt.id, detail, metadata);
    throw new AppError(`Delhivery rejected the shipment: ${detail}`, 422);
  }
  if (outcome !== "CREATED") {
    await orderTrackingRepository.markShipmentOutcomeUnknown(attempt.id, detail, metadata);
    throw new AppError(
      "Delhivery did not confirm the shipment. Check the Delhivery panel and reconcile it before retrying.",
      502,
    );
  }
  let shipment;
  try {
    shipment = await orderTrackingRepository.finishShipmentCreation(attempt.id, {
      awb,
      shipmentReference: null,
      trackingUrl: null,
      responseMetadata: metadata,
    });
  } catch (error) {
    // Delhivery HAS created this shipment, but SGS could not save it. Keep the
    // waybill recoverable: log it (a waybill is not a secret), try to park the
    // attempt as UNKNOWN with the waybill in its note so an admin can reconcile
    // it, and tell the admin the waybill. Never retry the booking.
    console.error(JSON.stringify({
      event: "delhivery_booking_not_saved",
      orderNumber: order.order_number,
      waybill: awb,
      errorCode: error.code || error.name,
    }));
    const note = `Delhivery created waybill ${awb} but SGS could not save it. Reconcile with this waybill.`;
    await orderTrackingRepository.markShipmentOutcomeUnknown(attempt.id, note, metadata).catch(() => {});
    throw new AppError(
      `Delhivery created the shipment (waybill ${awb}), but it could not be saved. Do not book again: reconcile this order with that waybill.`,
      500,
    );
  }
  let reconciledEventCount;
  try {
    reconciledEventCount = await reconcileUnmatchedEvents(awb, requestContext);
  } catch (error) {
    const reconciliationError = new AppError(
      "The shipment was created, but a queued carrier scan could not be reconciled. Do not retry shipment creation.",
      500,
    );
    reconciliationError.cause = error;
    throw reconciliationError;
  }
  return { ...shipment, reconciled_event_count: reconciledEventCount };
}

async function resolveUnknownOrderShipment(
  orderId,
  adminId,
  { awb, confirmedNotCreated, reason },
) {
  const requestId = randomUUID();
  const startedAt = Date.now();
  const normalizedAwb = typeof awb === "string" ? awb.trim() : "";
  const normalizedReason = typeof reason === "string" ? reason.trim() : "";
  if (normalizedReason.length < 5 || normalizedReason.length > 500) {
    throw new AppError("Provide a reconciliation reason between 5 and 500 characters.", 400);
  }
  if (normalizedAwb) {
    if (confirmedNotCreated || !/^[a-z0-9-]{4,120}$/i.test(normalizedAwb)) {
      throw new AppError("Enter a valid waybill or confirm that Delhivery did not create the shipment.", 400);
    }
  } else if (confirmedNotCreated !== true) {
    throw new AppError("Enter the existing waybill or confirm that Delhivery did not create the shipment.", 400);
  }
  let shipment;
  try {
    shipment = await orderTrackingRepository.resolveUnknownShipment(
      orderId,
      adminId,
      {
        awb: normalizedAwb || null,
        reason: normalizedReason,
      },
    );
    await recordOperation({
      operationName: "SHIPMENT_RECONCILIATION",
      requestId,
      orderId,
      httpMethod: "INTERNAL",
      endpointPath: "internal/shipment/reconciliation",
      requestPayload: {
        awb: normalizedAwb || null,
        confirmedNotCreated: !normalizedAwb,
        reasonProvided: Boolean(normalizedReason),
      },
      responsePayload: shipment,
      success: true,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    await recordOperation({
      operationName: "SHIPMENT_RECONCILIATION",
      requestId,
      orderId,
      httpMethod: "INTERNAL",
      endpointPath: "internal/shipment/reconciliation",
      requestPayload: { awb: normalizedAwb || null },
      success: false,
      errorCode: error.code || "RECONCILIATION_FAILED",
      errorMessage: error.message,
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
  let reconciledEventCount = 0;
  if (normalizedAwb) {
    try {
      reconciledEventCount = await reconcileUnmatchedEvents(normalizedAwb, {
        requestId,
        orderId,
      });
    } catch (error) {
      const reconciliationError = new AppError(
        "The shipment was reconciled, but a queued carrier scan could not be applied.",
        500,
      );
      reconciliationError.cause = error;
      throw reconciliationError;
    }
  }
  return { ...shipment, reconciled_event_count: reconciledEventCount };
}

async function getOrderShippingLabel(orderId, client = getDefaultDelhiveryClient()) {
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId, "DELHIVERY");
  if (!shipment) throw new AppError("A Delhivery shipment has not been created.", 404);
  if (shipment.creation_status !== "CREATED" || !shipment.awb) {
    throw new AppError("The Delhivery shipment does not have a confirmed waybill.", 409);
  }
  const requestId = randomUUID();
  const startedAt = Date.now();
  const requestContext = {
    requestId,
    orderId: shipment.order_id || orderId,
    orderNumber: shipment.external_order_reference,
  };
  const response = await client.getLabel(shipment.awb, {
    ...requestContext,
  });
  const labelUrl = extractLabelUrl(response);
  await recordOperation({
    operationName: "PACKING_SLIP_RESPONSE_VALIDATION",
    ...requestContext,
    httpMethod: "INTERNAL",
    endpointPath: "internal/shipping/packing-slip-validation",
    requestPayload: { awb: shipment.awb },
    responsePayload: labelUrl ? { label_available: true } : response,
    success: Boolean(labelUrl),
    errorCode: labelUrl ? null : "LABEL_URL_NOT_RETURNED",
    errorMessage: labelUrl ? null : "Delhivery did not return a supported PDF label link.",
    durationMs: Date.now() - startedAt,
  });
  if (!labelUrl) {
    throw new AppError("Delhivery did not return a supported PDF label link.", 502);
  }
  return { label_url: labelUrl };
}

// Fetches the label PDF Delhivery points to, validates it, and returns the bytes
// for download. Nothing is generated locally: if Delhivery's link does not
// deliver a real PDF the admin gets an error and can retry.
async function getOrderShippingLabelPdf(
  orderId,
  client = getDefaultDelhiveryClient(),
  { fetchImpl = globalThis.fetch } = {},
) {
  const { label_url: labelUrl } = await getOrderShippingLabel(orderId, client);
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId, "DELHIVERY");
  const requestContext = {
    requestId: randomUUID(),
    orderId,
    orderNumber: shipment?.external_order_reference,
  };
  const startedAt = Date.now();
  const fail = async (code, message, status = 502) => {
    await recordOperation({
      operationName: "LABEL_PDF_DOWNLOAD",
      ...requestContext,
      httpMethod: "GET",
      endpointPath: "label-download",
      requestPayload: { awb: shipment?.awb },
      success: false,
      errorCode: code,
      errorMessage: message,
      durationMs: Date.now() - startedAt,
    });
    throw new AppError(message, status);
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LABEL_TIMEOUT_MS);
  let response;
  let bytes;
  try {
    // The link is a pre-signed HTTPS Amazon S3 URL (validated by extractLabelUrl).
    // Redirects are refused so it cannot lead anywhere else.
    response = await fetchImpl(labelUrl, { redirect: "manual", signal: controller.signal });
    if (response.status !== 200) {
      return await fail("LABEL_HTTP_STATUS", "Delhivery's label file is not available right now. Please try again.");
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_LABEL_BYTES) {
      return await fail("LABEL_TOO_LARGE", "Delhivery's label file is larger than expected.");
    }
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof AppError) throw error;
    return await fail(
      error?.name === "AbortError" ? "LABEL_TIMEOUT" : "LABEL_NETWORK_ERROR",
      "Could not download the label from Delhivery. Please try again.",
      error?.name === "AbortError" ? 504 : 502,
    );
  } finally {
    clearTimeout(timer);
  }
  const contentType = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  // S3 may label a PDF as generic binary; anything that says it is another
  // document type (HTML/JSON error pages, images) is refused.
  const plausibleType = ["application/pdf", "application/octet-stream", "binary/octet-stream", ""].includes(contentType);
  if (!plausibleType) return fail("LABEL_NOT_PDF_TYPE", "Delhivery returned something other than a PDF label.");
  if (bytes.length < 100 || bytes.length > MAX_LABEL_BYTES || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
    return fail("LABEL_INVALID_PDF", "Delhivery's label file is not a valid PDF.");
  }
  await recordOperation({
    operationName: "LABEL_PDF_DOWNLOAD",
    ...requestContext,
    httpMethod: "GET",
    endpointPath: "label-download",
    requestPayload: { awb: shipment?.awb },
    responsePayload: { bytes: bytes.length },
    success: true,
    durationMs: Date.now() - startedAt,
  });
  return { bytes, filename: `delhivery-label-${String(shipment?.awb || "shipment").replace(/[^A-Za-z0-9-]/g, "")}.pdf` };
}

async function requestPickup(
  { adminId, pickupDate, pickupTime, shipmentIds },
  client = getDefaultDelhiveryClient(),
) {
  if (
    shipmentIds !== undefined &&
    (!Array.isArray(shipmentIds) ||
      shipmentIds.length === 0 ||
      !shipmentIds.every((id) => typeof id === "string" && UUID_PATTERN.test(id)) ||
      new Set(shipmentIds).size !== shipmentIds.length)
  ) {
    throw new AppError("Select valid shipments for the pickup.", 400);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pickupDate || "")) {
    throw new AppError("Enter a valid pickup date.", 400);
  }
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(pickupTime || "")) {
    throw new AppError("Enter a valid pickup time.", 400);
  }
  const scheduledAt = new Date(`${pickupDate}T${pickupTime}:00+05:30`);
  const [year, month, day] = pickupDate.split("-").map(Number);
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    throw new AppError("Enter a valid pickup date.", 400);
  }
  const now = new Date();
  const latestAllowedDate = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  if (
    Number.isNaN(scheduledAt.getTime()) ||
    scheduledAt <= now ||
    scheduledAt > latestAllowedDate
  ) {
    throw new AppError("Pickup must be scheduled in the future and within the next seven days.", 400);
  }
  const batch = await orderTrackingRepository.createPickupBatch({
    pickupLocation: env.delhiveryPickupLocation,
    pickupDate,
    pickupTime: `${pickupTime}:00`,
    adminId,
    shipmentIds,
  });
  let response;
  try {
    response = await client.createPickup({
      pickup_time: `${pickupTime}:00`,
      pickup_date: pickupDate,
      pickup_location: env.delhiveryPickupLocation,
      expected_package_count: batch.expected_package_count,
    }, { orderNumber: null });
  } catch (error) {
    const refused = isDefinitiveRefusal(error);
    await orderTrackingRepository.updatePickupBatch(batch.id, refused ? "FAILED" : "UNKNOWN", {
      providerResponse: { http_status: error.providerStatus || null, message: error.message },
    });
    if (refused) {
      throw new AppError(
        `Delhivery rejected the pickup request: ${error.message} The shipments are available for a new request.`,
        422,
      );
    }
    throw unconfirmedPickup(error.statusCode === 504 ? 504 : 502);
  }
  const providerReference = pickupReference(response);
  await orderTrackingRepository.updatePickupBatch(
    batch.id,
    providerReference ? "CREATED" : "UNKNOWN",
    { providerReference, providerResponse: sanitizePayload(response) },
  );
  if (!providerReference) throw unconfirmedPickup(502);
  return { ...batch, status: "CREATED", provider_reference: providerReference };
}

function unconfirmedPickup(statusCode) {
  return new AppError(
    "Delhivery did not confirm the pickup request. It will not be submitted again. Check the Delhivery panel, then resolve the request.",
    statusCode,
  );
}

async function listPickupRequests() {
  return orderTrackingRepository.listPickupRequests();
}

async function resolvePickupRequest(pickupRequestId, adminId, { outcome, reason, providerReference }) {
  if (typeof pickupRequestId !== "string" || !UUID_PATTERN.test(pickupRequestId)) {
    throw new AppError("Pickup request not found.", 404);
  }
  if (!PICKUP_OUTCOMES.includes(outcome)) {
    throw new AppError("Choose BOOKED, NOT_BOOKED or COMPLETED.", 400);
  }
  const normalizedReason = typeof reason === "string" ? reason.trim() : "";
  if (normalizedReason.length < 5 || normalizedReason.length > 500) {
    throw new AppError("Provide a reconciliation reason between 5 and 500 characters.", 400);
  }
  const reference = providerReference === undefined || providerReference === ""
    ? null
    : pickupReference({ pickup_id: providerReference });
  if (providerReference && !reference) {
    throw new AppError("Enter a valid Delhivery pickup ID.", 400);
  }
  return orderTrackingRepository.resolvePickupRequest(pickupRequestId, {
    outcome,
    adminId,
    reason: normalizedReason,
    providerReference: reference,
  });
}

async function refreshOrderTracking(orderId) {
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId, "DELHIVERY");
  if (!shipment) throw new AppError("A Delhivery shipment has not been created.", 404);
  await recordOperation({
    operationName: "TRACKING_REFRESH",
    orderId,
    orderNumber: shipment.external_order_reference,
    httpMethod: "INTERNAL",
    endpointPath: "internal/tracking/refresh",
    requestPayload: { awb: shipment.awb },
    success: false,
    errorCode: "NOT_IMPLEMENTED",
    errorMessage: "Tracking refresh is unavailable until the provider response schema is verified.",
    durationMs: 0,
  });
  throw new AppError(
    "Manual tracking sync is unavailable until Delhivery's tracking response schema is verified. Authenticated Scan Push events continue to update this order.",
    501,
  );
}

async function processScanPush(payload) {
  const event = parseScanPush(payload);
  if (!event) throw new AppError("Invalid Delhivery Scan Push payload.", 400);
  const result = await orderTrackingRepository.applyTrackingEvent(event);
  if (!result.matched) {
    const inserted = await orderTrackingRepository.insertUnmatchedEvent({
      awb: event.awb,
      fingerprint: event.fingerprint,
      reason: "UNMATCHED_AWB",
      rawPayload: event.rawPayload,
    });
    return { quarantined: true, duplicate: !inserted };
  }
  return {
    quarantined: false,
    duplicate: Boolean(result.duplicate),
    order_status: result.status,
  };
}

function authenticateWebhook(request) {
  if (
    typeof env.delhiveryWebhookToken !== "string" ||
    env.delhiveryWebhookToken.length < 32
  ) {
    throw new AppError("Delhivery webhook authentication is not configured.", 503);
  }
  const supplied = request.get(env.delhiveryWebhookAuthHeader);
  if (!safeHeaderEquals(supplied, env.delhiveryWebhookToken)) {
    throw new AppError("Invalid Delhivery webhook authorization.", 401);
  }
}

module.exports = {
  verifyPrepaidServiceability,
  verifyServiceability,
  buildManifestPayload,
  prepareManifestPayload,
  extractCarrierField,
  extractLabelUrl,
  checkOrderServiceability,
  createOrderShipment,
  resolveUnknownOrderShipment,
  getOrderShippingLabel,
  getOrderShippingLabelPdf,
  requestPickup,
  listPickupRequests,
  resolvePickupRequest,
  refreshOrderTracking,
  processScanPush,
  authenticateWebhook,
};
