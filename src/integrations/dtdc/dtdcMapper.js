const crypto = require("node:crypto");

function normalizePincode(value) {
  const pincode = String(value || "").trim();
  return /^\d{6}$/.test(pincode) ? pincode : null;
}

function parsePincodeResponse(response, destinationPincode) {
  const destination = normalizePincode(destinationPincode);
  if (!destination) throw new Error("Invalid DTDC destination pincode.");
  if (!response || typeof response !== "object") {
    return { serviceable: false, reason: "DTDC returned an invalid pincode response.", raw: response };
  }
  const payload = response.data && typeof response.data === "object" ? response.data : response;
  const zipcode = payload.ZIPCODE_RESP;
  let serviceable = null;
  if (zipcode && typeof zipcode === "object") {
    if (typeof zipcode.serviceable === "boolean") serviceable = zipcode.serviceable;
    if (typeof zipcode.is_serviceable === "boolean") serviceable = zipcode.is_serviceable;
  }
  if (typeof payload.serviceable === "boolean") serviceable = payload.serviceable;
  if (serviceable === null) {
    return {
      serviceable: false,
      reason: "DTDC pincode response did not confirm destination serviceability.",
      raw: payload,
    };
  }
  return {
    pincode: destination,
    serviceable,
    cod_serviceable: typeof payload.COD === "boolean" ? payload.COD : null,
    remote: payload.REMOTE === true || payload.remote === true,
    services: payload.SERV_LIST_DTLS || payload.SERV_LIST || null,
    branch: payload.SERV_BR || null,
    forward: payload.SERV_FR || null,
    city: payload.PIN_CITY || null,
    reason: serviceable ? null : "DTDC has not confirmed delivery to this pincode.",
    raw: payload,
  };
}

function normalizeBookingResponse(response) {
  if (!response || typeof response !== "object") {
    return { status: "FAILED", consignments: [], raw: response };
  }
  const payload = response.data && typeof response.data === "object" ? response.data : response;
  const candidates = [
    payload.consignments,
    payload.data,
    payload.result,
  ].find(Array.isArray);
  const consignments = candidates || [];
  return {
    status: payload.status ?? response.status ?? null,
    success: payload.success,
    consignments: consignments.map((item) => ({
      success: item.success === true,
      reference_number: item.reference_number || item.referenceNumber || null,
      courier_partner: item.courier_partner || item.courierPartner || null,
      courier_account: item.courier_account || item.courierAccount || null,
      courier_partner_reference_number:
        item.courier_partner_reference_number ||
        item.courierPartnerReferenceNumber ||
        null,
      chargeable_weight: item.chargeable_weight ?? item.chargeableWeight ?? null,
      customer_reference_number:
        item.customer_reference_number || item.customerReferenceNumber || null,
      pieces: item.pieces || null,
      awb:
        item.awb ||
        item.AWBNo ||
        item.consignment_number ||
        item.consignmentNumber ||
        null,
      barCodeData: item.barCodeData || null,
      raw: item,
    })),
    raw: payload,
  };
}

function normalizeTrackingResponse(response) {
  const payload = response?.data ?? response;
  const trackHeader = payload?.trackHeader || payload?.track_header || payload?.data?.trackHeader || null;
  const trackDetails = payload?.trackDetails || payload?.track_details || payload?.data?.trackDetails || [];
  return {
    statusCode: payload?.statusCode ?? payload?.status_code ?? null,
    statusFlag: payload?.statusFlag ?? payload?.status_flag ?? null,
    status: payload?.status ?? null,
    errorDetails: payload?.errorDetails ?? payload?.error_details ?? null,
    trackHeader: trackHeader && typeof trackHeader === "object" ? trackHeader : null,
    trackDetails: Array.isArray(trackDetails) ? trackDetails : [],
  };
}

function classifyBookingResponse(response) {
  if (!response || typeof response !== "object") {
    return {
      outcome: "UNKNOWN",
      reason: "DTDC returned an empty or invalid booking response.",
      normalized: normalizeBookingResponse(response),
    };
  }
  const normalized = normalizeBookingResponse(response);
  if (!Array.isArray(normalized.consignments) || normalized.consignments.length !== 1) {
    const explicitRejection =
      normalized.success === false ||
      /reject|fail|error/i.test(String(normalized.status || ""));
    return {
      outcome: explicitRejection ? "FAILED" : "UNKNOWN",
      reason: explicitRejection
        ? "DTDC explicitly rejected or failed the booking."
        : "DTDC booking response is incomplete or ambiguous.",
      normalized,
    };
  }
  const consignment = normalized.consignments[0];
  if (consignment.success !== true) {
    return {
      outcome: "FAILED",
      reason: "DTDC explicitly rejected the consignment.",
      normalized,
    };
  }
  if (!consignment.reference_number || !consignment.awb) {
    return {
      outcome: "UNKNOWN",
      reason: "DTDC confirmed a consignment but required identifiers are incomplete.",
      normalized,
    };
  }
  return {
    outcome: "BOOKED",
    reason: null,
    normalized,
  };
}

function canAttemptDtdcBooking(status) {
  return status === "FAILED";
}

function canAttemptDtdcCancellation(status) {
  return !["REQUESTED", "UNKNOWN", "PARTIAL", "CANCELLED"].includes(status);
}

function identifyUnknownBooking(trackHeader, externalReference) {
  if (!trackHeader || typeof trackHeader !== "object") return null;
  const awb = String(trackHeader.strShipmentNo || "").trim();
  if (!/^[a-z0-9-]{4,120}$/i.test(awb)) return null;
  const trackedReference = String(trackHeader.strRefNo || "").trim();
  if (
    trackedReference &&
    trackedReference !== String(externalReference || "").trim()
  ) {
    return null;
  }

  return {
    awb,
    referenceNumber: trackedReference || String(externalReference || "").trim(),
  };
}

function normalizeTrackingMode(mode, identifier) {
  const normalizedMode = String(mode || "").trim().toLowerCase();
  if (!["cnno", "reference"].includes(normalizedMode)) {
    throw new Error("DTDC tracking mode must be cnno or reference.");
  }
  const normalizedIdentifier = String(identifier || "").trim();
  if (!normalizedIdentifier) {
    throw new Error("DTDC tracking identifier is required.");
  }
  if (normalizedMode === "cnno") {
    if (!/^[a-z0-9-]{4,120}$/i.test(normalizedIdentifier)) {
      throw new Error("DTDC AWB is invalid.");
    }
  } else if (normalizedIdentifier.length > 120) {
    throw new Error("DTDC reference number is invalid.");
  }
  return { trkType: normalizedMode, strcnno: normalizedIdentifier };
}

function classifyCancellationResponse(response) {
  if (!response || typeof response !== "object") {
    return {
      outcome: "UNKNOWN",
      reason: "DTDC returned an empty or invalid cancellation response.",
    };
  }

  const data =
    response.data && typeof response.data === "object"
      ? response.data
      : response;
  if (typeof data.success !== "boolean") {
    return {
      outcome: "UNKNOWN",
      reason: "DTDC cancellation success was not confirmed.",
    };
  }
  const entries = Array.isArray(data.successConsignments)
    ? data.successConsignments
    : null;
  if (entries !== null && entries.length > 0) {
    const allSucceeded =
      entries.length === 1 &&
      entries.every((entry) => entry?.success === true);
    const anySucceeded = entries.some((entry) => entry?.success === true);
    if (data.success === true && allSucceeded) {
      return { outcome: "CANCELLED", reason: null };
    }
    if (data.success !== true && anySucceeded) {
      return {
        outcome: "PARTIAL",
        reason: "DTDC reported partial cancellation success.",
      };
    }
  }
  if (data.success === true) {
    return {
      outcome: "UNKNOWN",
      reason: "DTDC success was returned without a validated successful consignment.",
    };
  }
  if (entries && entries.some((entry) => entry?.success === false)) {
    return {
      outcome: "REJECTED",
      reason: "DTDC explicitly rejected the cancellation.",
    };
  }
  return {
    outcome: "REJECTED",
    reason: "DTDC explicitly rejected the cancellation.",
  };
}

function mapTrackingEvent(detail, trackHeader = null) {
  if (!detail || typeof detail !== "object") return null;
  const action = String(detail.strAction || detail.action || "").trim();
  const code = String(detail.strCode || detail.code || "").trim();
  const statusText = action || code || "";
  if (!statusText) return null;
  const date = String(detail.strActionDate || detail.actionDate || "").trim();
  const time = String(detail.strActionTime || detail.actionTime || "").trim();
  const timestamp = date
    ? new Date(`${date}${time ? ` ${time}` : ""}`)
    : new Date(trackHeader?.strStatusTransOn || 0);
  if (Number.isNaN(timestamp.getTime())) return null;
  const upper = `${statusText} ${code}`.toUpperCase();
  let normalizedStatus = null;
  let isException = false;
  if (/\bDELIVER|DELIVERED\b/.test(upper)) normalizedStatus = "DELIVERED";
  else if (/OUT\s*FOR|DISPATCHED|ON\s*WAY/.test(upper)) normalizedStatus = "OUT_FOR_DELIVERY";
  else if (/MANIFEST|PICK|SHIPPED|IN\s*TRANSIT|BOOKED/.test(upper)) normalizedStatus = "SHIPPED";
  else if (/ATTEMPT|HELD|HOLD|RTO|NOT\s*DELIVER|UNDELIVER/.test(upper)) {
    isException = true;
  }
  const raw = detail;
  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify({
      awb: trackHeader?.strShipmentNo || detail.strCNNo || null,
      code,
      action,
      date,
      time,
      remarks: detail.strRemarks || detail.remarks || null,
    }))
    .digest("hex");
  return {
    code,
    action,
    location: String(detail.strDestination || detail.strOrigin || detail.location || "").trim() || null,
    timestamp,
    normalizedStatus,
    isException,
    customerMessage:
      String(detail.strRemarks || detail.remarks || "").trim() ||
      statusText,
    fingerprint,
    rawPayload: raw,
  };
}

module.exports = {
  normalizePincode,
  parsePincodeResponse,
  normalizeBookingResponse,
  normalizeTrackingResponse,
  mapTrackingEvent,
  classifyBookingResponse,
  classifyCancellationResponse,
  canAttemptDtdcBooking,
  canAttemptDtdcCancellation,
  identifyUnknownBooking,
  normalizeTrackingMode,
};
