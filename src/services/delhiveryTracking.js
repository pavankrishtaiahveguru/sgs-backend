const { createHash } = require("node:crypto");

const statusRank = {
  ORDER_PLACED: 0,
  CONFIRMED: 1,
  PROCESSING: 2,
  SHIPPED: 3,
  OUT_FOR_DELIVERY: 4,
  DELIVERED: 5,
};

function normalizeText(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function statusFromDelhiveryEvent(statusType, status) {
  const type = normalizeText(statusType).toUpperCase();
  const label = normalizeText(status).toLowerCase();
  if (type === "DL" && label === "delivered") return "DELIVERED";
  if (type === "UD" && label === "dispatched") return "OUT_FOR_DELIVERY";
  if (
    type === "UD" &&
    label === "in transit"
  ) {
    return "SHIPPED";
  }
  return null;
}

function customerExceptionMessage(statusType, status) {
  const type = normalizeText(statusType).toUpperCase();
  const label = normalizeText(status).toLowerCase();
  if (type === "RT" || (type === "DL" && label === "rto")) {
    return "Delhivery reported that this shipment is being returned to the origin.";
  }
  if (type === "CN" || label === "cancelled" || label === "canceled") {
    return "Delhivery reported that this shipment was cancelled.";
  }
  if (label === "lost") {
    return "Delhivery reported an issue with this shipment. Please contact customer support.";
  }
  if (["undelivered", "delivery attempted", "ndr"].includes(label)) {
    return "Delhivery could not complete delivery. The shipment may be attempted again or returned.";
  }
  return null;
}

function parseEventTimestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const timestamp = value.trim();
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp);
  const date = new Date(hasTimezone ? timestamp : `${timestamp}+05:30`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function sanitizeScanPayload(payload) {
  const shipment = payload?.Shipment;
  const status = shipment?.Status;
  return {
    Shipment: {
      AWB: normalizeText(shipment?.AWB),
      ReferenceNo: normalizeText(shipment?.ReferenceNo) || undefined,
      PickUpDate: normalizeText(shipment?.PickUpDate) || undefined,
      NSLCode: normalizeText(shipment?.NSLCode) || undefined,
      Sortcode: normalizeText(shipment?.Sortcode) || undefined,
      Status: {
        Status: normalizeText(status?.Status),
        StatusDateTime: normalizeText(status?.StatusDateTime),
        StatusType: normalizeText(status?.StatusType).toUpperCase(),
        StatusLocation: normalizeText(status?.StatusLocation) || undefined,
        Instructions: normalizeText(status?.Instructions) || undefined,
      },
    },
  };
}

function parseScanPush(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const shipment = payload.Shipment;
  const status = shipment?.Status;
  const awb = normalizeText(shipment?.AWB);
  const statusType = normalizeText(status?.StatusType).toUpperCase();
  const statusLabel = normalizeText(status?.Status);
  const eventTimestamp = parseEventTimestamp(status?.StatusDateTime);
  if (
    !/^[a-z0-9-]{4,120}$/i.test(awb) ||
    !statusType ||
    !statusLabel ||
    !eventTimestamp
  ) {
    return null;
  }

  const rawPayload = sanitizeScanPayload(payload);
  const eventCode = normalizeText(shipment?.NSLCode) || `${statusType}:${statusLabel}`;
  const location = normalizeText(status?.StatusLocation) || null;
  const customerMessage = customerExceptionMessage(statusType, statusLabel);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({
      awb: awb.toUpperCase(),
      statusType,
      status: statusLabel.toLowerCase(),
      eventCode,
      eventTimestamp: eventTimestamp.toISOString(),
      location,
      instructions: normalizeText(status?.Instructions),
    }))
    .digest("hex");
  return {
    awb,
    externalEventId: null,
    statusType,
    status: statusLabel,
    eventCode,
    normalizedStatus: statusFromDelhiveryEvent(statusType, statusLabel),
    location,
    eventTimestamp,
    isException: Boolean(customerMessage),
    customerMessage,
    fingerprint,
    rawPayload,
  };
}

function extractDocumentedScans(payload) {
  if (Array.isArray(payload)) {
    return payload.map(parseScanPush).filter(Boolean);
  }
  const direct = parseScanPush(payload);
  if (direct) return [direct];
  if (Array.isArray(payload?.Shipment)) {
    return payload.Shipment
      .map((shipment) => parseScanPush({ Shipment: shipment }))
      .filter(Boolean);
  }
  return [];
}

function isForwardProgress(currentStatus, nextStatus) {
  return (
    statusRank[nextStatus] !== undefined &&
    statusRank[nextStatus] > (statusRank[currentStatus] ?? -1)
  );
}

module.exports = {
  statusFromDelhiveryEvent,
  customerExceptionMessage,
  parseEventTimestamp,
  parseScanPush,
  extractDocumentedScans,
  isForwardProgress,
};
