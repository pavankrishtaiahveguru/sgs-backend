// The single email delivery service. Every outgoing application email (customer
// OTP, transactional notifications and admin alerts) is sent through send()
// below, which uses ONE Resend client. There is no other provider and no
// fallback: when Resend is not configured nothing is sent.
//
// A successful response means Resend ACCEPTED the message and returned its id.
// It is not proof that the recipient received it; no delivery event is tracked.
const { Resend } = require("resend");
const { env, checkEmailConfiguration } = require("../config/env");

const DEFAULT_TIMEOUT_MS = 15_000;

// Failure classes drive the queue's retry behaviour:
//   PERMANENT      the message itself is rejected; retrying cannot help.
//   BLOCKED        credentials, sender, quota or rate limit; nothing is wrong with
//                  the message, so the queue retries later without using up attempts.
//   TRANSIENT      provider/network trouble or an ambiguous outcome; retried with
//                  backoff. Resend's idempotency key makes a repeat safe.
//   DUPLICATE_RISK Resend reports the same key was used for different content, so
//                  an earlier attempt may already have been accepted; never retried.
class EmailProviderError extends Error {
  constructor(message, { code, kind, statusCode = null, retryAfterSeconds = null }) {
    super(message);
    this.name = "EmailProviderError";
    this.code = code;
    this.kind = kind;
    this.statusCode = statusCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function classifyResendError(error, headers, { aborted }) {
  const name = error?.name || "";
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : null;
  const retryAfter = Number.parseInt(headers?.["retry-after"], 10);
  const retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null;
  const make = (kind, code) => ({ kind, code, statusCode, retryAfterSeconds });

  if (aborted) return make("TRANSIENT", "ETIMEDOUT");
  if (["missing_api_key", "invalid_api_key", "restricted_api_key", "invalid_access"].includes(name)) {
    return make("BLOCKED", "EAUTH");
  }
  if (name === "invalid_from_address" || (name === "validation_error" && statusCode === 403)) {
    return make("BLOCKED", "ESENDER"); // e.g. the sending domain is not verified
  }
  if (name === "rate_limit_exceeded") return make("BLOCKED", "ERATELIMIT");
  if (["daily_quota_exceeded", "monthly_quota_exceeded", "run_quota_exceeded"].includes(name)) {
    return make("BLOCKED", "EQUOTA");
  }
  if (name === "invalid_idempotent_request") return make("DUPLICATE_RISK", "EDUPLICATE_RISK");
  if (name === "concurrent_idempotent_requests") return make("TRANSIENT", "ECONCURRENT");
  if (
    ["validation_error", "missing_required_field", "invalid_parameter", "invalid_attachment",
      "invalid_idempotency_key", "not_found", "method_not_allowed"].includes(name)
  ) {
    return make("PERMANENT", "EVALIDATION");
  }
  if (statusCode === null) return make("TRANSIENT", "ENETWORK");
  return make("TRANSIENT", statusCode >= 500 ? "EPROVIDER" : "EUNKNOWN");
}

function senderAddress(config = env) {
  const address = config.resendFromEmail;
  const name = String(config.resendFromName || "").replace(/["<>\r\n,;]/g, "").trim();
  return name ? `${name} <${address}>` : address;
}

// Test hook: replaces the network call. Nothing else changes, so rendering,
// queueing and error handling are exercised exactly as in production.
let override = null;
function setTransportForTests(transport) {
  override = transport;
}
const captured = [];
function useCaptureForTests() {
  override = async ({ to, subject, html, text, replyTo, idempotencyKey }) => {
    captured.push({ to, subject, html, text, replyTo, idempotencyKey, at: new Date() });
    return { messageId: `test-${captured.length}`, provider: "test" };
  };
}

// One lazily created client, keyed by the API key so a rotated key is picked up.
let client = null;
let clientKey = null;
function getClient() {
  if (!client || clientKey !== env.resendApiKey) {
    client = new Resend(env.resendApiKey);
    clientKey = env.resendApiKey;
  }
  return client;
}
function resetClientForTests() {
  client = null;
  clientKey = null;
}
function setClientForTests(fake) {
  client = fake;
  clientKey = env.resendApiKey;
}

function isConfigured() {
  return checkEmailConfiguration(env).configured;
}

async function send({ to, subject, html, text, replyTo, idempotencyKey, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (override) return override({ to, subject, html, text, replyTo, idempotencyKey });
  if (!isConfigured()) {
    throw new EmailProviderError("Email delivery is not configured.", {
      code: "EMAIL_NOT_CONFIGURED",
      kind: "BLOCKED",
    });
  }
  const payload = { from: senderAddress(), to: [to], subject };
  if (html) payload.html = html;
  if (text) payload.text = text;
  const reply = replyTo || env.resendReplyTo;
  if (reply) payload.replyTo = reply;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const options = { signal: controller.signal };
    if (idempotencyKey) options.idempotencyKey = idempotencyKey;
    const { data, error, headers } = await getClient().emails.send(payload, options);
    if (error) {
      const details = classifyResendError(error, headers, { aborted: controller.signal.aborted });
      throw new EmailProviderError(`Resend: ${error.name || "error"}${error.message ? ` - ${error.message}` : ""}`, details);
    }
    if (!data?.id) {
      throw new EmailProviderError("Resend accepted the request but returned no message id.", {
        code: "EPROVIDER",
        kind: "TRANSIENT",
      });
    }
    return { messageId: String(data.id), provider: "resend" };
  } catch (error) {
    if (error instanceof EmailProviderError) throw error;
    // Anything thrown instead of returned (SDK/runtime/network) is an unknown outcome.
    throw new EmailProviderError(`Resend request failed: ${error?.name || "Error"}`, {
      code: controller.signal.aborted ? "ETIMEDOUT" : "ENETWORK",
      kind: "TRANSIENT",
    });
  } finally {
    clearTimeout(timer);
  }
}

function status() {
  return {
    enabled: true,
    provider: override ? "test" : isConfigured() ? "resend" : "none",
    configured: Boolean(override) || isConfigured(),
    admin_notification_email_set: Boolean(env.adminNotificationEmail || env.adminEmail),
  };
}

module.exports = {
  EmailProviderError,
  send,
  status,
  senderAddress,
  captured,
  setTransportForTests,
  useCaptureForTests,
  setClientForTests,
  resetClientForTests,
};
