const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const pool = require("../config/database");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const { assertOrderCarrier } = require("../utils/orderCarrier");
const orderTrackingRepository = require("../repositories/orderTrackingRepository");
const { recordOperation } = require("./dtdcDiagnosticsService");
const { createDtdcClient } = require("../integrations/dtdc/dtdcClient");
const {
  getDtdcConfig,
  assertBookingConfigured,
  assertTrackingConfigured,
  assertLabelConfigured,
  assertCancellationConfigured,
  getDtdcStatus,
  getTrackingRequestPath,
} = require("../integrations/dtdc/dtdcConfig");
const {
  normalizePincode,
  parsePincodeResponse,
  normalizeBookingResponse,
  normalizeTrackingResponse,
  mapTrackingEvent,
  parseDtdcTimestamp,
  classifyTrackingResponse,
  classifyBookingResponse,
  classifyCancellationResponse,
  canAttemptDtdcBooking,
  canAttemptDtdcCancellation,
  identifyUnknownBooking,
  normalizeTrackingMode,
} = require("../integrations/dtdc/dtdcMapper");
const { gramsToKilograms } = require("./dtdcWeightService");
const { DTDC_STANDARD_SERVICE } = require("./dtdcAdapter");

function makeClient() {
  return createDtdcClient({ diagnosticsWriter: recordOperation });
}

// DTDC's documented examples use plain 10-digit mobile numbers, so a +91/91
// prefix is stripped.
function validatePhone(value) {
  const phone = String(value || "").replace(/[^\d+]/g, "");
  const match = /^(?:\+?91)?([6-9]\d{9})$/.exec(phone);
  return match ? match[1] : null;
}

function validateDimensions(input) {
  const dimensions = {};
  for (const key of ["length", "width", "height"]) {
    const value = Number(input?.[key]);
    if (!Number.isFinite(value) || value <= 0) {
      throw new AppError(
        "DTDC booking requires confirmed length, width and height in centimetres.",
        400,
      );
    }
    dimensions[key] = value;
  }
  return dimensions;
}

async function getStatus() {
  return getDtdcStatus();
}

// Only DTDC Standard can be booked. An order placed under any other DTDC
// service (including the retired Surface and Air) is refused rather than being
// booked silently as Standard.
function assertDtdcStandardOrder(order) {
  if (order.shipping_carrier !== "DTDC") {
    throw new AppError("This order was not booked with DTDC.", 409);
  }
  if (order.shipping_service !== DTDC_STANDARD_SERVICE) {
    throw new AppError(
      `This order was placed with ${order.shipping_service || "an unknown service"}, which is not DTDC Standard. It cannot be booked as DTDC Standard.`,
      409,
    );
  }
}

async function getShipmentOrder(orderId) {
  const order = await orderTrackingRepository.getShipmentOrder(orderId);
  if (!order) throw new AppError("Order not found.", 404);
  return order;
}

async function checkPincode(orderId) {
  const config = getDtdcConfig();
  if (!config.pincodeApiBaseUrl) {
    throw new AppError("DTDC pincode integration is not configured.", 503);
  }
  const order = await getShipmentOrder(orderId);
  assertOrderCarrier(order, "DTDC");
  const destinationPincode = normalizePincode(order.shipping_address?.postal_code);
  if (!destinationPincode) {
    throw new AppError("The order does not have a valid delivery pincode.", 400);
  }
  const originPincode = normalizePincode(config.origin.pincode);
  if (!originPincode) {
    throw new AppError("DTDC origin pincode is not configured.", 503);
  }
  const client = makeClient();
  const url = client.apiUrl(config.pincodeApiBaseUrl, "ratecalapi/PincodeApiCall");
  const response = await client.request({
    operationName: "PINCODE_SERVICEABILITY",
    url,
    method: "POST",
    jsonBody: { orgPincode: originPincode, desPincode: destinationPincode },
    sensitiveValues: [config.apiKey],
    accept: "application/json",
    context: {
      orderId,
      orderNumber: order.order_number,
      httpMethod: "POST",
      endpointPath: url.pathname,
    },
  });
  const result = parsePincodeResponse(response.data, destinationPincode);
  if (!result.serviceable) {
    result.reason = result.reason || "DTDC has not confirmed this destination.";
  }
  return result;
}

async function reserveDtdcShipment(orderId, fingerprint, requestSummary, dimensions) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const orderResult = await client.query(
      `SELECT id, order_number, payment_status, shipping_status,
              shipping_service, shipping_carrier, package_weight_grams
       FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = orderResult.rows[0];
    if (!order) throw new AppError("Order not found.", 404);
    if (order.payment_status !== "PAID") {
      throw new AppError("A DTDC shipment can only be created for a paid order.", 409);
    }
    if (!["CONFIRMED", "PROCESSING"].includes(order.shipping_status)) {
      throw new AppError("This order is not eligible for DTDC shipment creation.", 409);
    }
    assertDtdcStandardOrder(order);
    const shipmentResult = await client.query(
      `SELECT creation_status FROM order_shipments
       WHERE order_id = $1 FOR UPDATE`,
      [orderId],
    );
    const existing = shipmentResult.rows[0];
    if (
      existing &&
      !canAttemptDtdcBooking(existing.creation_status)
    ) {
      throw new AppError(
        existing.creation_status === "UNKNOWN"
          ? "The previous DTDC booking outcome is unknown. Reconcile it before retrying."
          : "A DTDC shipment already exists or is being created for this order.",
        409,
      );
    }
    if (existing) {
      const retried = await client.query(
        `UPDATE order_shipments
         SET provider = 'DTDC',
             creation_status = 'IN_PROGRESS',
             request_fingerprint = $2,
             last_error = NULL,
             response_metadata = $3,
             package_weight_kg = $4,
             package_length_cm = $5,
             package_width_cm = $6,
             package_height_cm = $7,
             updated_at = NOW()
         WHERE order_id = $1 AND creation_status = 'FAILED'
         RETURNING id, order_id`,
        [
          orderId,
          fingerprint,
          JSON.stringify({ booking_request: requestSummary }),
          Number(weightGramsToKg(order.package_weight_grams)),
          dimensions.length,
          dimensions.width,
          dimensions.height,
        ],
      );
      await client.query("COMMIT");
      return retried.rows[0];
    }
    const inserted = await client.query(
      `INSERT INTO order_shipments (
         order_id, provider, carrier_service, service_name,
         external_order_reference, creation_status, request_fingerprint,
         response_metadata, package_weight_kg,
         package_length_cm, package_width_cm, package_height_cm
       )
       VALUES ($1, 'DTDC', $2, $3, $4, 'IN_PROGRESS', $5, $6, $7, $8, $9, $10)
       RETURNING id, order_id`,
      [
        orderId,
        order.shipping_service,
        order.shipping_service_name || "DTDC",
        order.order_number,
        fingerprint,
        JSON.stringify({ booking_request: requestSummary }),
        Number(weightGramsToKg(order.package_weight_grams)),
        dimensions.length,
        dimensions.width,
        dimensions.height,
      ],
    );
    await client.query("COMMIT");
    return inserted.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function buildBookingPayload(order, dimensions) {
  const config = getDtdcConfig();
  assertBookingConfigured(config);
  const address = order.shipping_address || {};
  const destinationName = String(
    address.recipient_name || order.customer_name || "",
  ).trim();
  const destinationPhone = validatePhone(address.mobile || order.customer_mobile);
  const destinationPincode = normalizePincode(address.postal_code);
  const destinationAddress = [address.address_line_1, address.address_line_2]
    .filter(Boolean)
    .join(", ")
    .trim();
  const weightGrams = Number(order.package_weight_grams);
  if (!Number.isFinite(weightGrams) || weightGrams <= 0) {
    throw new AppError("The order has no valid stored shipment weight.", 400);
  }
  if (
    !destinationName ||
    !destinationPhone ||
    !destinationPincode ||
    !destinationAddress ||
    !String(address.city || "").trim() ||
    !String(address.state || "").trim()
  ) {
    throw new AppError("The destination address is incomplete for DTDC booking.", 400);
  }
  const returnAddress = config.returnAddress;
  if (
    !returnAddress.name ||
    !returnAddress.phone ||
    !returnAddress.address_line_1 ||
    !returnAddress.pincode ||
    !returnAddress.city_name ||
    !returnAddress.state_name
  ) {
    throw new AppError("DTDC return address is not configured.", 503);
  }
  const description = (order.items || [])
    .map((item) =>
      `${item.product_name}${item.variant_name ? ` (${item.variant_name})` : ""} x${item.quantity}`,
    )
    .join(", ")
    .slice(0, 250); // DTDC: description max 250 characters
  const quantity = (order.items || []).reduce(
    (total, item) => total + Number(item.quantity || 0),
    0,
  );
  const totalAmount = Number(order.total_amount);
  if (!description || quantity < 1 || !Number.isFinite(totalAmount) || totalAmount < 0) {
    throw new AppError("The order shipment information is incomplete.", 400);
  }
  const weight = gramsToKilograms(weightGrams);
  const consignment = {
    customer_code: config.customerCode,
    service_type_id: config.standardServiceTypeId,
    load_type: config.defaultLoadType,
    consignment_type: config.defaultConsignmentType,
    description,
    dimension_unit: "cm",
    length: String(dimensions.length),
    width: String(dimensions.width),
    height: String(dimensions.height),
    weight_unit: "kg",
    weight,
    declared_value: totalAmount.toFixed(2),
    num_pieces: "1",
    origin_details: {
      name: config.origin.name,
      phone: validatePhone(config.origin.phone),
      alternate_phone: validatePhone(config.origin.alternate_phone) || undefined,
      email: config.origin.email || undefined,
      address_line_1: config.origin.address_line_1,
      address_line_2: config.origin.address_line_2 || undefined,
      pincode: config.origin.pincode,
      city: config.origin.city,
      state: config.origin.state,
    },
    destination_details: {
      name: destinationName,
      phone: destinationPhone,
      email: String(address.email || "").trim() || undefined,
      address_line_1: destinationAddress,
      address_line_2: undefined,
      pincode: destinationPincode,
      city: String(address.city).trim(),
      state: String(address.state).trim(),
    },
    return_details: {
      name: returnAddress.name,
      phone: validatePhone(returnAddress.phone),
      email: returnAddress.email || undefined,
      address_line_1: returnAddress.address_line_1,
      address_line_2: returnAddress.address_line_2 || undefined,
      city_name: returnAddress.city_name,
      pincode: returnAddress.pincode,
      state_name: returnAddress.state_name,
    },
    customer_reference_number: order.order_number,
    cod_collection_mode: "",
    cod_amount: "",
    commodity_id: config.commodityId,
    eway_bill: "",
    is_risk_surcharge_applicable: false,
    invoice_number: "",
    invoice_date: "",
    reference_number: "",
  };
  if (!consignment.origin_details.phone || !validatePhone(consignment.return_details.phone)) {
    throw new AppError("DTDC origin or return phone configuration is invalid.", 503);
  }
  if (!config.defaultLoadType || !config.defaultConsignmentType) {
    throw new AppError("DTDC load or consignment type is not configured.", 503);
  }
  return { consignments: [consignment] };
}

async function createShipment(orderId, adminInput = {}) {
  const config = getDtdcConfig();
  assertBookingConfigured(config);
  const dimensions = validateDimensions(adminInput);
  const order = await getShipmentOrder(orderId);
  assertDtdcStandardOrder(order);
  // The pincode API is separate from the booking API and is not covered by the
  // documented api-key services. When it is not configured, DTDC itself rejects
  // an unserviceable destination (per-consignment success=false).
  if (config.pincodeApiBaseUrl) {
    const serviceability = await checkPincode(orderId);
    if (!serviceability.serviceable) {
      throw new AppError(
        serviceability.reason || "DTDC is not serviceable for this destination.",
        409,
      );
    }
  }
  const payload = buildBookingPayload(order, dimensions);
  const fingerprint = require("node:crypto")
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
  const requestSummary = {
    requested_at: new Date().toISOString(),
    customer_reference_number: order.order_number,
    service_type_id: payload.consignments[0].service_type_id,
    load_type: payload.consignments[0].load_type,
    consignment_type: payload.consignments[0].consignment_type,
    weight_unit: payload.consignments[0].weight_unit,
    weight: payload.consignments[0].weight,
    dimensions_cm: {
      length: payload.consignments[0].length,
      width: payload.consignments[0].width,
      height: payload.consignments[0].height,
    },
  };
  const reserved = await reserveDtdcShipment(
    orderId,
    fingerprint,
    requestSummary,
    dimensions,
  );
  const client = makeClient();
  const url = client.apiUrl(
    config.orderApiBaseUrl,
    "api/customer/integration/consignment/softdata",
  );
  // Set as soon as DTDC confirms a consignment, so a failure while saving it
  // locally can never lose the AWB.
  let confirmedAwb = null;
  try {
    const response = await client.request({
      operationName: "SHIPMENT_BOOKING",
      url,
      method: "POST",
      jsonBody: payload,
      headers: { "api-key": config.apiKey },
      sensitiveValues: [config.apiKey, config.password],
      context: {
        orderId,
        orderNumber: order.order_number,
        shipmentId: reserved.id,
        httpMethod: "POST",
        endpointPath: url.pathname,
      },
    });
    const classification = classifyBookingResponse(response.data);
    const normalized = classification.normalized;
    if (classification.outcome === "FAILED") {
      await pool.query(
        `UPDATE order_shipments
         SET creation_status = 'FAILED',
             last_error = $2,
             response_metadata = jsonb_set(
               COALESCE(response_metadata, '{}'::JSONB),
               '{provider_response}',
               $3::JSONB,
               true
             ),
             updated_at = NOW()
         WHERE id = $1`,
        [reserved.id, classification.reason, JSON.stringify(normalized.raw)],
      );
      throw new AppError(classification.reason, 409);
    }
    if (classification.outcome === "UNKNOWN") {
      await pool.query(
        `UPDATE order_shipments
         SET creation_status = 'UNKNOWN',
             last_error = $2,
             response_metadata = jsonb_set(
               COALESCE(response_metadata, '{}'::JSONB),
               '{provider_response}',
               $3::JSONB,
               true
             ),
             updated_at = NOW()
         WHERE id = $1 AND creation_status = 'IN_PROGRESS'`,
        [reserved.id, classification.reason, JSON.stringify(normalized.raw)],
      );
      throw new AppError(classification.reason, 502);
    }
    const consignment = normalized.consignments[0];
    confirmedAwb = consignment.awb;
    await pool.query(
      `UPDATE order_shipments
       SET creation_status = 'CREATED',
           carrier_service = $2,
           service_name = $3,
           shipment_reference = $4,
           awb = $5,
           chargeable_weight_kg = $6,
           package_weight_kg = $7,
           package_length_cm = $8,
           package_width_cm = $9,
           package_height_cm = $10,
           shipment_created_at = NOW(),
           last_synced_at = NOW(),
           last_error = NULL,
           response_metadata = $11,
           updated_at = NOW()
       WHERE id = $1`,
      [
        reserved.id,
        order.shipping_service,
        order.shipping_service_name || "DTDC",
        consignment.reference_number,
        consignment.awb,
        consignment.chargeable_weight === null
          ? null
          : String(consignment.chargeable_weight),
        Number(weightGramsToKg(order.package_weight_grams)),
        dimensions.length,
        dimensions.width,
        dimensions.height,
        JSON.stringify(normalized.raw),
      ],
    );
    return {
      id: reserved.id,
      order_id: orderId,
      creation_status: "CREATED",
      awb: consignment.awb,
      shipment_reference: consignment.reference_number,
      chargeable_weight: consignment.chargeable_weight,
    };
  } catch (error) {
    if (confirmedAwb) {
      // DTDC created the consignment but saving it failed. Keep the AWB so an
      // admin can reconcile; never leave the row IN_PROGRESS or allow a rebook.
      await pool.query(
        `UPDATE order_shipments
         SET creation_status = 'UNKNOWN',
             last_error = $2,
             response_metadata = jsonb_set(
               COALESCE(response_metadata, '{}'::JSONB),
               '{confirmed_by_dtdc}',
               $3::JSONB,
               true
             ),
             updated_at = NOW()
         WHERE id = $1 AND creation_status = 'IN_PROGRESS'`,
        [
          reserved.id,
          "DTDC confirmed the booking but it could not be saved. Reconcile with the AWB.",
          JSON.stringify({ awb: confirmedAwb }),
        ],
      ).catch(() => {});
      throw error;
    }
    if (
      error instanceof AppError &&
      error.statusCode === 409 &&
      error.message.includes("rejected")
    ) {
      await pool.query(
        `UPDATE order_shipments
         SET creation_status = 'FAILED', last_error = $2, updated_at = NOW()
         WHERE id = $1 AND creation_status = 'IN_PROGRESS'`,
        [reserved.id, error.message],
      );
    } else if (
      error instanceof AppError &&
      error.httpStatus >= 400 &&
      error.httpStatus < 500
    ) {
      // DTDC answered 4xx (bad key / invalid request): it did not create a
      // consignment, so the booking can be corrected and retried safely.
      const message =
        error.authenticationFailure
          ? "DTDC rejected the API key. Check DTDC_API_KEY."
          : `DTDC rejected the booking request: ${error.message}`;
      await pool.query(
        `UPDATE order_shipments
         SET creation_status = 'FAILED', last_error = $2, updated_at = NOW()
         WHERE id = $1 AND creation_status = 'IN_PROGRESS'`,
        [reserved.id, message.slice(0, 500)],
      );
      throw new AppError(message, error.authenticationFailure ? 502 : 409);
    } else if (
      error instanceof AppError &&
      (error.providerOutcomeUnknown || [502, 504].includes(error.statusCode))
    ) {
      await pool.query(
        `UPDATE order_shipments
         SET creation_status = 'UNKNOWN', last_error = $2, updated_at = NOW()
         WHERE id = $1 AND creation_status = 'IN_PROGRESS'`,
        [reserved.id, "DTDC booking outcome is unknown."],
      );
    }
    throw error;
  }
}

function weightGramsToKg(weightGrams) {
  return gramsToKilograms(weightGrams);
}

async function getLabel(orderId) {
  const config = getDtdcConfig();
  assertLabelConfigured(config);
  const order = await getShipmentOrder(orderId);
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId);
  if (!shipment || shipment.provider !== "DTDC" || !shipment.shipment_reference) {
    throw new AppError("A confirmed DTDC shipment reference is required.", 409);
  }
  if (shipment.label_file_path) {
    return { file_path: shipment.label_file_path, cached: true };
  }
  const client = makeClient();
  const url = client.apiUrl(
    config.labelApiBaseUrl,
    "api/customer/integration/consignment/shippinglabel/stream",
  );
  url.searchParams.set("reference_number", shipment.shipment_reference);
  url.searchParams.set("label_code", config.labelCode);
  url.searchParams.set("label_format", config.labelFormat);
  const response = await client.request({
    operationName: "SHIPPING_LABEL",
    url,
    method: "GET",
    headers: { "api-key": config.apiKey },
    sensitiveValues: [config.apiKey],
    accept: "*/*",
    context: {
      orderId,
      orderNumber: order.order_number,
      shipmentId: shipment.id,
      httpMethod: "GET",
      endpointPath: url.pathname,
    },
  });
  let pdfBuffer = response.buffer;
  // The documented Base64 response is {"referenceNumber": "...", "label": "..."}.
  const encoded =
    response.data && typeof response.data === "object"
      ? [response.data.label, response.data.base64, response.data.data].find(
          (value) => typeof value === "string" && value.length > 0,
        )
      : null;
  if (config.labelFormat === "base64" || encoded) {
    if (!encoded) {
      throw new AppError("DTDC returned no Base64 label.", 502);
    }
    if (
      response.data.referenceNumber &&
      String(response.data.referenceNumber).trim() !==
        String(shipment.shipment_reference).trim()
    ) {
      throw new AppError("DTDC returned a label for a different shipment.", 502);
    }
    pdfBuffer = Buffer.from(encoded, "base64");
  }
  if (
    !pdfBuffer ||
    pdfBuffer.length < 100 ||
    pdfBuffer.subarray(0, 4).toString("ascii") !== "%PDF"
  ) {
    throw new AppError("DTDC returned an invalid PDF shipping label.", 502);
  }
  await fs.mkdir(path.join(env.uploadDir, "dtdc", shipment.id), { recursive: true });
  const fileName = `${randomUUID()}.pdf`;
  const filePath = path.join(env.uploadDir, "dtdc", shipment.id, fileName);
  await fs.writeFile(filePath, pdfBuffer, { mode: 0o600 });
  const relativePath = path.relative(env.uploadDir, filePath).split(path.sep).join("/");
  await pool.query(
    `UPDATE order_shipments
     SET label_file_path = $2, updated_at = NOW()
     WHERE id = $1`,
    [shipment.id, relativePath],
  );
  return { file_path: relativePath, cached: false };
}

async function refreshTracking(orderId, input = {}) {
  const config = getDtdcConfig();
  assertTrackingConfigured(config);
  const order = await getShipmentOrder(orderId);
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId);
  if (!shipment || shipment.provider !== "DTDC") {
    throw new AppError("This order does not have a DTDC shipment.", 409);
  }
  const requestedMode =
    String(input.trkType || input.mode || "cnno").trim().toLowerCase();
  const requestedIdentifier =
    requestedMode === "cnno"
      ? String(input.identifier || input.awb || shipment.awb || "").trim()
      : String(input.identifier || input.referenceNumber || input.reference_number ||
          shipment.shipment_reference || shipment.external_order_reference || "").trim();
  let normalizedTracking;
  try {
    normalizedTracking = normalizeTrackingMode(requestedMode, requestedIdentifier);
  } catch (error) {
    throw new AppError(error.message, 400);
  }
  const mode = normalizedTracking.trkType;
  const trackingIdentifier = normalizedTracking.strcnno;
  const client = makeClient();
  const token = await client.authenticateTracking({
    orderId,
    orderNumber: order.order_number,
    shipmentId: shipment.id,
  });
  const url = client.apiUrl(
    config.trackingApiBaseUrl,
    getTrackingRequestPath(config),
  );
  let response;
  try {
    response = await client.request({
      operationName: "TRACKING_REFRESH",
      url,
      method: "POST",
      jsonBody: { trkType: mode, strcnno: trackingIdentifier, addtnlDtl: "Y" },
      headers: { "x-access-token": token },
      sensitiveValues: [token, config.password],
      context: {
        orderId,
        orderNumber: order.order_number,
        shipmentId: shipment.id,
        httpMethod: "POST",
        endpointPath: url.pathname,
      },
    });
  } catch (error) {
    if (!error.authenticationFailure) throw error;
    client.invalidateTrackingToken();
    const refreshedToken = await client.authenticateTracking(
      {
        orderId,
        orderNumber: order.order_number,
        shipmentId: shipment.id,
      },
      { forceCredentials: true },
    );
    response = await client.request({
      operationName: "TRACKING_REFRESH",
      url,
      method: "POST",
      jsonBody: { trkType: mode, strcnno: trackingIdentifier, addtnlDtl: "Y" },
      headers: { "x-access-token": refreshedToken },
      sensitiveValues: [refreshedToken, config.password],
      context: {
        orderId,
        orderNumber: order.order_number,
        shipmentId: shipment.id,
        httpMethod: "POST",
        endpointPath: url.pathname,
      },
    });
  }
  const normalized = normalizeTrackingResponse(response.data);
  const trackingResult = classifyTrackingResponse(normalized);
  if (!trackingResult.ok) {
    // HTTP 200 with statusFlag false / FAILED / NO DATA FOUND: nothing is
    // written and the order is not advanced.
    throw new AppError(trackingResult.reason, trackingResult.notFound ? 404 : 502);
  }
  const trackedAwb =
    mode === "cnno"
      ? trackingIdentifier
      : String(normalized.trackHeader?.strShipmentNo || shipment.awb || "").trim();
  const { eventsImported } = await orderTrackingRepository.applyDtdcTracking({
    orderId,
    shipmentId: shipment.id,
    awb: trackedAwb,
    events: normalized.trackDetails
      .map((detail) => mapTrackingEvent(detail, normalized.trackHeader))
      .filter(Boolean),
    summary: {
      statusType: normalized.statusFlag || null,
      status: normalized.trackHeader?.strStatus || normalized.status || null,
      location: normalized.trackHeader?.strDestination || null,
      eventTimestamp: parseDtdcTimestamp(
        normalized.trackHeader?.strStatusTransOn,
        normalized.trackHeader?.strStatusTransTime,
      ),
      exceptionMessage: normalized.errorDetails
        ? JSON.stringify(normalized.errorDetails)
        : null,
      tracking: {
        trkType: mode,
        strcnno: trackingIdentifier,
        trackHeader: normalized.trackHeader,
      },
    },
  });
  return {
    status: normalized.status,
    trackHeader: normalized.trackHeader,
    eventsImported,
    trackingMode: mode,
    trackingIdentifier,
    awb: trackedAwb,
  };
}

async function reconcileUnknownBooking(orderId, adminId, input = {}) {
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId);
  if (!shipment || shipment.provider !== "DTDC") {
    throw new AppError("This order does not have a DTDC shipment.", 404);
  }
  if (shipment.creation_status !== "UNKNOWN") {
    throw new AppError("Only an UNKNOWN DTDC booking can be reconciled.", 409);
  }

  const reason = String(input.reason || "").trim();
  if (reason.length < 5 || reason.length > 500) {
    throw new AppError("Provide a reconciliation reason between 5 and 500 characters.", 400);
  }
  const awb = String(input.awb || "").trim();
  const referenceNumber = String(input.reference_number || "").trim();
  if (input.confirmed_not_created === true) {
    await pool.query(
      `UPDATE order_shipments
       SET creation_status = 'FAILED',
           awb = NULL,
           shipment_reference = NULL,
           last_error = $2,
           response_metadata = jsonb_set(
             COALESCE(response_metadata, '{}'::JSONB),
             '{manual_reconciliation}',
             $3::JSONB,
             true
           ),
           updated_at = NOW()
       WHERE id = $1 AND creation_status = 'UNKNOWN'`,
      [
        shipment.id,
        reason,
        JSON.stringify({ outcome: "FAILED", adminId, reason, confirmed_not_created: true }),
      ],
    );
    return { creation_status: "FAILED", reconciled: true };
  }
  if (awb || referenceNumber) {
    if (
      !/^[a-z0-9-]{4,120}$/i.test(awb) ||
      !referenceNumber ||
      referenceNumber.length > 120
    ) {
      throw new AppError("Provide a valid AWB and DTDC reference number.", 400);
    }
    await pool.query(
      `UPDATE order_shipments
       SET creation_status = 'CREATED',
           awb = $2,
           shipment_reference = $3,
           shipment_created_at = NOW(),
           last_error = NULL,
           response_metadata = jsonb_set(
             COALESCE(response_metadata, '{}'::JSONB),
             '{manual_reconciliation}',
             $4::JSONB,
             true
           ),
           updated_at = NOW()
       WHERE id = $1 AND creation_status = 'UNKNOWN'`,
      [
        shipment.id,
        awb,
        referenceNumber,
        JSON.stringify({ outcome: "CREATED", adminId, reason, awb, referenceNumber }),
      ],
    );
    return {
      creation_status: "CREATED",
      reconciled: true,
      awb,
      shipment_reference: referenceNumber,
    };
  }

  const config = getDtdcConfig();
  assertTrackingConfigured(config);
  const order = await getShipmentOrder(orderId);
  const client = makeClient();
  const token = await client.authenticateTracking({
    orderId,
    orderNumber: order.order_number,
    shipmentId: shipment.id,
  });
  const url = client.apiUrl(
    config.trackingApiBaseUrl,
    getTrackingRequestPath(config),
  );
  let response;
  try {
    response = await client.request({
      operationName: "UNKNOWN_BOOKING_RECONCILIATION",
      url,
      method: "POST",
      jsonBody: {
        trkType: "reference",
        strcnno: shipment.external_order_reference,
        addtnlDtl: "Y",
      },
      headers: { "x-access-token": token },
      sensitiveValues: [token, config.password],
      context: {
        orderId,
        orderNumber: order.order_number,
        shipmentId: shipment.id,
        httpMethod: "POST",
        endpointPath: url.pathname,
      },
    });
  } catch (error) {
    await pool.query(
      `UPDATE order_shipments
       SET last_error = 'Automatic reconciliation was inconclusive.',
           response_metadata = jsonb_set(
             COALESCE(response_metadata, '{}'::JSONB),
             '{reconciliation_attempt}',
             $2::JSONB,
             true
           ),
           updated_at = NOW()
       WHERE id = $1 AND creation_status = 'UNKNOWN'`,
      [
        shipment.id,
        JSON.stringify({ outcome: "INCONCLUSIVE", reason, error: error.message }),
      ],
    );
    throw new AppError(
      "DTDC reconciliation could not confirm or reject the unknown booking.",
      502,
    );
  }
  const normalized = normalizeTrackingResponse(response.data);
  const header = normalized.trackHeader;
  const identified = identifyUnknownBooking(
    header,
    shipment.external_order_reference,
  );
  if (!identified) {
    await pool.query(
      `UPDATE order_shipments
       SET last_error = 'Automatic tracking reconciliation was inconclusive.',
           updated_at = NOW()
       WHERE id = $1 AND creation_status = 'UNKNOWN'`,
      [shipment.id],
    );
    return {
      creation_status: "UNKNOWN",
      reconciled: false,
      reason: "DTDC did not positively identify the shipment.",
    };
  }
  await pool.query(
    `UPDATE order_shipments
     SET creation_status = 'CREATED',
         awb = $2,
         shipment_reference = $3,
         shipment_created_at = NOW(),
         last_error = NULL,
         response_metadata = jsonb_set(
           COALESCE(response_metadata, '{}'::JSONB),
           '{automatic_reconciliation}',
           $4::JSONB,
           true
         ),
         updated_at = NOW()
     WHERE id = $1 AND creation_status = 'UNKNOWN'`,
    [
      shipment.id,
      identified.awb,
      identified.referenceNumber,
      JSON.stringify({
        outcome: "CREATED",
        adminId,
        reason,
        awb: identified.awb,
        reference_number: identified.referenceNumber,
      }),
    ],
  );
  return {
    creation_status: "CREATED",
    reconciled: true,
    awb: identified.awb,
    shipment_reference: identified.referenceNumber,
  };
}

async function cancelShipment(orderId, adminId, reason) {
  const config = getDtdcConfig();
  assertCancellationConfigured(config);
  const order = await getShipmentOrder(orderId);
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId);
  if (!shipment || shipment.provider !== "DTDC") {
    throw new AppError("This order does not have a DTDC shipment.", 409);
  }
  if (!shipment.awb) throw new AppError("The DTDC AWB is missing.", 400);
  if (shipment.creation_status !== "CREATED") {
    throw new AppError("Only a booked DTDC shipment can be cancelled.", 409);
  }
  if (["DELIVERED", "CANCELLED", "RETURNED"].includes(order.shipping_status)) {
    throw new AppError("This shipment is not eligible for cancellation.", 409);
  }
  if (!canAttemptDtdcCancellation(shipment.cancellation_status)) {
    throw new AppError("DTDC cancellation has already been requested or confirmed.", 409);
  }
  const reservation = await pool.query(
    `UPDATE order_shipments
     SET cancellation_status = 'REQUESTED', updated_at = NOW()
     WHERE id = $1
       AND cancellation_status IS DISTINCT FROM 'REQUESTED'
       AND cancellation_status IS DISTINCT FROM 'CANCELLED'
     RETURNING id`,
    [shipment.id],
  );
  if (!reservation.rows[0]) {
    throw new AppError("DTDC cancellation has already been requested or confirmed.", 409);
  }
  const client = makeClient();
  const url = client.apiUrl(
    config.cancellationApiBaseUrl,
    "api/customer/integration/consignment/cancel",
  );
  const payload = { AWBNo: [shipment.awb], customerCode: config.customerCode };
  let response;
  try {
    response = await client.request({
      operationName: "SHIPMENT_CANCELLATION",
      url,
      method: "POST",
      jsonBody: payload,
      headers: { "api-key": config.apiKey },
      sensitiveValues: [config.apiKey],
      context: {
        orderId,
        orderNumber: order.order_number,
        shipmentId: shipment.id,
        httpMethod: "POST",
        endpointPath: url.pathname,
      },
    });
  } catch (error) {
    if (error.httpStatus >= 400 && error.httpStatus < 500) {
      // DTDC rejected the request outright (bad key / invalid request): the
      // consignment was not cancelled, so release the reservation and keep
      // the shipment cancellable.
      await pool.query(
        `UPDATE order_shipments
         SET cancellation_status = $2, updated_at = NOW()
         WHERE id = $1 AND cancellation_status = 'REQUESTED'`,
        [shipment.id, shipment.cancellation_status || "NOT_REQUESTED"],
      );
      throw new AppError(
        error.authenticationFailure
          ? "DTDC rejected the API key. Check DTDC_API_KEY."
          : `DTDC rejected the cancellation request: ${error.message}`,
        error.authenticationFailure ? 502 : 409,
      );
    }
    await pool.query(
      `UPDATE order_shipments
       SET cancellation_status = 'UNKNOWN',
           response_metadata = jsonb_set(
             COALESCE(response_metadata, '{}'::JSONB),
             '{cancellation}',
             $2::JSONB,
             true
           ),
           updated_at = NOW()
       WHERE id = $1`,
      [
        shipment.id,
        JSON.stringify({
          reason,
          outcome: "UNKNOWN",
          error: error.message,
        }),
      ],
    );
    throw new AppError(
      "DTDC cancellation outcome is unknown. Reconcile it before retrying.",
      502,
    );
  }
  const data = response.data?.data ?? response.data;
  const classification = classifyCancellationResponse(data, shipment.awb);
  await pool.query(
    `UPDATE order_shipments
     SET cancellation_status = $2::text,
         cancelled_at = CASE WHEN $2::text = 'CANCELLED' THEN NOW() ELSE cancelled_at END,
         response_metadata = jsonb_set(
           COALESCE(response_metadata, '{}'::JSONB),
           '{cancellation}',
           $3::JSONB,
           true
         ),
         updated_at = NOW()
     WHERE id = $1`,
    [
      shipment.id,
      classification.outcome === "CANCELLED"
        ? "CANCELLED"
        : classification.outcome,
      JSON.stringify({ reason, response: data, outcome: classification.outcome }),
    ],
  );
  if (classification.outcome === "CANCELLED") {
    await pool.query(
      `INSERT INTO order_status_history (
         order_id, status, source, description, reason, actor_id,
         event_timestamp, source_key
       )
       VALUES ($1, $2, 'ADMIN', $3, $4, $5, NOW(), $6)
       ON CONFLICT DO NOTHING`,
      [
        orderId,
        order.shipping_status,
        "DTDC shipment cancellation confirmed.",
        reason,
        adminId,
        `dtdc-cancel:${shipment.id}`,
      ],
    );
    return { cancellation_status: "CANCELLED", response: data };
  }
  if (classification.outcome === "PARTIAL") {
    throw new AppError(
      "DTDC reported partial cancellation success. Manual reconciliation is required.",
      409,
    );
  }
  if (classification.outcome === "UNKNOWN") {
    throw new AppError(
      "DTDC cancellation outcome is unknown. Reconcile it before retrying.",
      502,
    );
  }
  throw new AppError(
    classification.reason || "DTDC explicitly rejected the cancellation.",
    409,
  );
}

async function reconcileUnknownCancellation(orderId, adminId, input = {}) {
  const order = await getShipmentOrder(orderId);
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId);
  if (!shipment || shipment.provider !== "DTDC") {
    throw new AppError("This order does not have a DTDC shipment.", 404);
  }
  if (!["REQUESTED", "UNKNOWN", "PARTIAL"].includes(shipment.cancellation_status)) {
    throw new AppError("This DTDC cancellation outcome is not unresolved.", 409);
  }
  const reason = String(input.reason || "").trim();
  if (reason.length < 5 || reason.length > 500) {
    throw new AppError("Provide a reconciliation reason between 5 and 500 characters.", 400);
  }
  let nextStatus = "UNKNOWN";
  if (input.confirmed_cancelled === true) nextStatus = "CANCELLED";
  if (input.confirmed_not_cancelled === true) nextStatus = "REJECTED";
  await pool.query(
    `UPDATE order_shipments
     SET cancellation_status = $2::text,
         cancelled_at = CASE WHEN $2::text = 'CANCELLED' THEN NOW() ELSE cancelled_at END,
         response_metadata = jsonb_set(
           COALESCE(response_metadata, '{}'::JSONB),
           '{cancellation_reconciliation}',
           $3::JSONB,
           true
         ),
         updated_at = NOW()
     WHERE id = $1`,
    [
      shipment.id,
      nextStatus,
      JSON.stringify({
        adminId,
        reason,
        confirmed_cancelled: input.confirmed_cancelled === true,
        confirmed_not_cancelled: input.confirmed_not_cancelled === true,
        outcome: nextStatus,
      }),
    ],
  );
  if (nextStatus === "CANCELLED") {
    await pool.query(
      `INSERT INTO order_status_history (
         order_id, status, source, description, reason, actor_id,
         event_timestamp, source_key
       )
       VALUES ($1, $2, 'ADMIN', $3, $4, $5, NOW(), $6)
       ON CONFLICT DO NOTHING`,
      [
        orderId,
        order.shipping_status,
        "DTDC shipment cancellation manually confirmed.",
        reason,
        adminId,
        `dtdc-cancel-reconcile:${shipment.id}`,
      ],
    );
  }
  return { cancellation_status: nextStatus };
}

async function getEpod(orderId) {
  const config = getDtdcConfig();
  if (!config.epodApiBaseUrl || !config.apiKey) {
    throw new AppError("DTDC ePOD integration is not configured.", 503);
  }
  const order = await getShipmentOrder(orderId);
  const shipment = await orderTrackingRepository.getShipmentByOrderId(orderId);
  if (!shipment || shipment.provider !== "DTDC" || !shipment.shipment_reference) {
    throw new AppError("A confirmed DTDC shipment reference is required.", 409);
  }
  const client = makeClient();
  const url = client.apiUrl(
    config.epodApiBaseUrl,
    "api/customer/integration/consignment/ePodLabel",
  );
  const response = await client.request({
    operationName: "EPOD_RETRIEVE",
    url,
    method: "POST",
    jsonBody: { reference_number_list: [shipment.shipment_reference] },
    headers: { "api-key": config.apiKey },
    sensitiveValues: [config.apiKey],
    context: {
      orderId,
      orderNumber: order.order_number,
      shipmentId: shipment.id,
      httpMethod: "POST",
      endpointPath: url.pathname,
    },
  });
  await pool.query(
    `UPDATE order_shipments
     SET response_metadata = jsonb_set(
           COALESCE(response_metadata, '{}'::JSONB),
           '{epod}',
           $2::JSONB,
           true
         ),
         updated_at = NOW()
     WHERE id = $1`,
    [shipment.id, JSON.stringify(response.data)],
  );
  return { response: response.data };
}

module.exports = {
  getStatus,
  checkPincode,
  createShipment,
  buildBookingPayload,
  getLabel,
  refreshTracking,
  cancelShipment,
  reconcileUnknownBooking,
  reconcileUnknownCancellation,
  getEpod,
};

