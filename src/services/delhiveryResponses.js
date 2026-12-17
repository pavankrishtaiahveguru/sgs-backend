// Classifies Delhivery booking responses. "Unknown" means the booking may exist
// at Delhivery, so it must never be retried without a person checking first.
const { sanitizeErrorText } = require("../utils/delhiveryDiagnosticsSanitizer");

const AWB_PATTERN = /^[a-z0-9-]{4,120}$/i;
// HTTP statuses that mean Delhivery refused the request without acting on it.
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 415, 422, 429]);
const POSSIBLY_EXISTS = /duplicate|already/i;

function text(value) {
  const joined = Array.isArray(value)
    ? value.filter((item) => typeof item === "string").join("; ")
    : typeof value === "string" ? value : "";
  return sanitizeErrorText(joined.trim())?.slice(0, 300) || "";
}

function isDefinitiveRefusal(error) {
  return REFUSAL_STATUSES.has(error?.providerStatus) &&
    !POSSIBLY_EXISTS.test(error.message || "");
}

// Delhivery answers HTTP 200 for rejected manifests too, so a waybill alone
// proves nothing. The "Success" package status is not in Delhivery's published
// docs (only "Fail" is); anything unrecognised stays UNKNOWN.
function classifyManifestResponse(response, orderNumber) {
  const unknown = (detail) => ({ outcome: "UNKNOWN", awb: null, detail });
  if (!response || typeof response !== "object" || !Array.isArray(response.packages)) {
    return unknown("Delhivery returned a malformed manifest response.");
  }
  const [shipment] = response.packages;
  if (response.packages.length !== 1 || !shipment || typeof shipment !== "object") {
    return unknown(text(response.rmk) || "Delhivery did not describe exactly one package.");
  }
  const status = String(shipment.status || "").trim().toLowerCase();
  const remarks = text(shipment.remarks) || text(response.rmk);
  if (response.success === false && status === "fail") {
    return POSSIBLY_EXISTS.test(remarks)
      ? unknown(remarks)
      : { outcome: "REJECTED", awb: null, detail: remarks || "No reason was given." };
  }
  const awb = typeof shipment.waybill === "string" ? shipment.waybill.trim() : "";
  if (response.success !== true || response.error === true || status !== "success") {
    return unknown(remarks || "Delhivery did not confirm that the shipment succeeded.");
  }
  if (!AWB_PATTERN.test(awb)) return unknown("Delhivery did not return a valid waybill.");
  if (shipment.refnum && String(shipment.refnum) !== String(orderNumber)) {
    return unknown("Delhivery's response refers to a different order.");
  }
  return { outcome: "CREATED", awb, detail: null };
}

// A booked pickup is documented to return a numeric pickup_id.
function pickupReference(response) {
  const id = String(response?.pickup_id ?? "").trim();
  return /^[1-9]\d{0,30}$/.test(id) ? id : null;
}

module.exports = { classifyManifestResponse, pickupReference, isDefinitiveRefusal };
