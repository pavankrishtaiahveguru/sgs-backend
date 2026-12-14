const REDACTED = "[REDACTED]";
const MAX_STRING_LENGTH = 2_000;
const MAX_PAYLOAD_LENGTH = 16_000;

const sensitiveFieldPattern =
  /(?:authorization|token|secret|password|credential|api.?key|webhook|email|phone|mobile|telephone|recipient|consignee|receiver|contact|customer.?name|(^|_)name$|address|(^|_)add$|street|locality|delivery.?instruction|razorpay|card.?number|cvv|upi.?id)/i;

function sanitizeString(value, sensitiveValues = []) {
  let sanitized = value
    .replace(/(?:Token|Bearer)\s+[^\s,;]+/gi, "[REDACTED]")
    .replace(/([?&][^=&#\s]+)=([^&#\s]*)/g, "$1=[REDACTED]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, REDACTED)
    .replace(/(?:\+?91[\s-]?)?[6-9]\d(?:[\s-]?\d){8}\b/g, REDACTED)
    .replace(/\b(?:address|addr)\s*[:=]\s*[^\r\n]*/gi, `address=${REDACTED}`)
    .replace(
      /\b\d{1,5}\s+(?:[\w.'-]+\s+){0,5}(?:street|st|road|rd|avenue|ave|lane|ln|nagar|colony|apartment|apt|flat|building|bldg|sector)\b[^;\r\n]*/gi,
      REDACTED,
    )
    .slice(0, MAX_STRING_LENGTH);
  for (const sensitiveValue of sensitiveValues) {
    if (typeof sensitiveValue === "string" && sensitiveValue.length >= 4) {
      sanitized = sanitized.split(sensitiveValue).join(REDACTED);
    }
  }
  return sanitized;
}

function sanitizeValue(value, depth = 0, sensitiveValues = []) {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") return sanitizeString(value, sensitiveValues);
  if (depth >= 8) return "[MAX_DEPTH]";
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) =>
      sanitizeValue(item, depth + 1, sensitiveValues));
  }
  if (typeof value !== "object") return String(value);

  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 100)
      .map(([key, item]) => [
        key.slice(0, 100),
        sensitiveFieldPattern.test(key)
          ? REDACTED
          : sanitizeValue(item, depth + 1, sensitiveValues),
      ]),
  );
}

function sanitizePayload(value, sensitiveValues = []) {
  if (value === undefined) return null;
  const sanitized = sanitizeValue(value, 0, sensitiveValues);
  const serialized = JSON.stringify(sanitized);
  if (serialized.length <= MAX_PAYLOAD_LENGTH) return sanitized;
  return {
    truncated: true,
    preview: serialized.slice(0, MAX_PAYLOAD_LENGTH - 100),
  };
}

function sanitizeErrorText(value, sensitiveValues = []) {
  return typeof value === "string"
    ? sanitizeString(value, sensitiveValues).slice(0, 500)
    : null;
}

module.exports = { sanitizePayload, sanitizeErrorText };
