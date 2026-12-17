const { randomUUID } = require("node:crypto");
const AppError = require("../utils/appError");
const {
  env,
  validateDelhiveryEnvironment,
} = require("../config/env");
const { recordOperation } = require("./delhiveryDiagnosticsService");
const { sanitizeErrorText } = require("../utils/delhiveryDiagnosticsSanitizer");

const ENDPOINTS = Object.freeze({
  serviceability: "c/api/pin-codes/json/",
  manifest: "api/cmu/create.json",
  tracking: "api/v1/packages/json/",
  label: "api/p/packing_slip",
  pickup: "fm/request/new/",
  shippingCharges: "api/kinko/v1/invoice/charges/.json",
});

function safeCarrierMessage(value, secret = "") {
  const message = typeof value === "string" ? value : "";
  const redacted = message
    .replace(/(?:Token|Bearer)\s+[^\s,;]+/gi, "[redacted]")
    .replace(/[\r\n]+/g, " ")
    .trim();
  const withoutSecret = secret
    ? redacted.split(secret).join("[redacted]")
    : redacted;
  return sanitizeErrorText(withoutSecret)?.slice(0, 300) || "";
}

function createDelhiveryClient({
  baseUrl,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = 12_000,
  diagnosticsWriter = recordOperation,
  environment = env.delhiveryEnvironment || "unknown",
}) {
  if (!baseUrl || !token) {
    throw new AppError("Delhivery is not configured on the server.", 503);
  }
  if (typeof fetchImpl !== "function") {
    throw new AppError("The server does not support outbound HTTP requests.", 503);
  }

  async function request(
    operationName,
    path,
    { method = "GET", query, jsonBody, manifestBody, context = {} } = {},
  ) {
    const url = new URL(path, `${baseUrl.replace(/\/+$/, "")}/`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers = {
      Accept: "application/json",
      Authorization: `Token ${token}`,
    };
    let body;
    if (manifestBody !== undefined) {
      headers["Content-Type"] = "application/json";
      body = `format=json&data=${encodeURIComponent(JSON.stringify(manifestBody))}`;
    } else if (jsonBody !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(jsonBody);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const requestId = context.requestId || randomUUID();
    const startedAt = Date.now();
    const requestPayload = {
      query,
      body: manifestBody ?? jsonBody,
      ...(context.diagnosticMetadata
        ? { diagnostic_metadata: context.diagnosticMetadata }
        : {}),
    };
    const writeDiagnostic = async (entry) => {
      try {
        await diagnosticsWriter({
          operationName,
          requestId,
          requestTimestamp: new Date(startedAt),
          orderId: context.orderId,
          orderNumber: context.orderNumber,
          httpMethod: method,
          endpointPath: url.pathname,
          environment,
          requestPayload,
          sensitiveValues: [token],
          durationMs: Date.now() - startedAt,
          ...entry,
        });
      } catch (error) {
        console.error(JSON.stringify({
          event: "delhivery_diagnostics_writer_failed",
          operation: operationName,
          errorCode: error.code || error.name || "DIAGNOSTICS_WRITER_ERROR",
        }));
      }
    };
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = error?.name === "AbortError";
      const errorCode = timedOut ? "TIMEOUT" : error?.code || "NETWORK_ERROR";
      const errorMessage = timedOut
        ? "Delhivery request timed out."
        : "Unable to reach Delhivery.";
      await writeDiagnostic({
        httpStatus: null,
        success: false,
        errorCode,
        errorMessage,
        responsePayload: null,
      });
      if (error?.name === "AbortError") {
        throw new AppError("Delhivery request timed out.", 504);
      }
      throw new AppError("Unable to reach Delhivery.", 502);
    } finally {
      clearTimeout(timeout);
    }

    let raw;
    try {
      raw = await response.text();
    } catch (error) {
      await writeDiagnostic({
        httpStatus: response.status,
        success: false,
        errorCode: error?.code || "RESPONSE_READ_ERROR",
        errorMessage: "Unable to read the Delhivery response body.",
        responsePayload: null,
      });
      throw new AppError("Unable to read the Delhivery response.", 502);
    }
    let data;
    let responseParseError = false;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      responseParseError = true;
      data = null;
    }
    if (responseParseError && response.ok) {
      const errorMessage = "Delhivery returned an unreadable response.";
      await writeDiagnostic({
        httpStatus: response.status,
        success: false,
        responsePayload: { raw_body: raw },
        errorCode: "MALFORMED_JSON",
        errorMessage,
      });
      throw new AppError(errorMessage, 502);
    }
    if (!response.ok) {
      const providerMessage = safeCarrierMessage(
        data?.detail || data?.message || data?.rmk || data?.error ||
          (responseParseError ? raw : ""),
        token,
      );
      const message = providerMessage ||
        `Delhivery request failed with HTTP ${response.status}.`;
      const authenticationFailure = response.status === 401;
      const accessForbidden = response.status === 403;
      await writeDiagnostic({
        httpStatus: response.status,
        success: false,
        responsePayload: data ?? (raw ? { raw_body: raw } : null),
        errorCode: authenticationFailure
          ? "AUTHENTICATION_FAILED"
          : accessForbidden
            ? "ACCESS_FORBIDDEN"
            : responseParseError
              ? "MALFORMED_JSON"
              : data?.code || data?.error_code || `HTTP_${response.status}`,
        errorMessage: authenticationFailure
          ? providerMessage || "Delhivery authentication failed (HTTP 401)."
          : accessForbidden
            ? providerMessage || "Delhivery access was denied (HTTP 403)."
            : responseParseError
              ? "Delhivery returned an unreadable error response."
              : message,
      });
      const providerError = new AppError(message, 502);
      providerError.providerCode = data?.code || data?.error_code || null;
      providerError.providerStatus = response.status;
      throw providerError;
    }
    await writeDiagnostic({
      httpStatus: response.status,
      success: true,
      responsePayload: data,
      errorCode: null,
      errorMessage: null,
    });
    return data;
  }

  return {
    checkPincode(pincode, context) {
      return request("PINCODE_SERVICEABILITY", ENDPOINTS.serviceability, {
        query: { filter_codes: pincode },
        context,
      });
    },
    getShippingCharges(
      { mode, weightGrams, originPincode, destinationPincode, status },
      context,
    ) {
      return request("SHIPPING_RATE", ENDPOINTS.shippingCharges, {
        query: {
          md: mode,
          cgm: weightGrams,
          o_pin: originPincode,
          d_pin: destinationPincode,
          ss: status,
        },
        context,
      });
    },
    createManifest(payload, context) {
      return request("SHIPMENT_MANIFEST", ENDPOINTS.manifest, {
        method: "POST",
        manifestBody: payload,
        context,
      });
    },
    track({ awb, orderReference }, context) {
      return request("TRACKING_REFRESH", ENDPOINTS.tracking, {
        query: {
          waybill: awb,
          ref_ids: orderReference,
        },
        context,
      });
    },
    getLabel(awb, context) {
      return request("PACKING_SLIP_RETRIEVAL", ENDPOINTS.label, {
        query: { wbns: awb, pdf: "true", pdf_size: "A4" },
        context,
      });
    },
    createPickup(payload, context) {
      return request("PICKUP_REQUEST_CREATION", ENDPOINTS.pickup, {
        method: "POST",
        jsonBody: payload,
        context,
      });
    },
  };
}

// Every outbound Delhivery call gets its client here, before anything is
// reserved or sent, so invalid settings can never reach the carrier.
function getDefaultDelhiveryClient() {
  try {
    validateDelhiveryEnvironment();
  } catch {
    throw new AppError("Delhivery is not configured on the server.", 503);
  }
  const expectedHost =
    env.delhiveryEnvironment === "staging"
      ? "staging-express.delhivery.com"
      : env.delhiveryEnvironment === "production"
        ? "track.delhivery.com"
        : null;
  if (
    !expectedHost ||
    !env.delhiveryApiBaseUrl ||
    !env.delhiveryApiToken ||
    !env.delhiveryPickupLocation
  ) {
    throw new AppError("Delhivery is not configured on the server.", 503);
  }
  let baseUrl;
  try {
    baseUrl = new URL(env.delhiveryApiBaseUrl);
  } catch {
    throw new AppError("Delhivery API base URL is invalid.", 503);
  }
  if (
    baseUrl.protocol !== "https:" ||
    baseUrl.hostname !== expectedHost ||
    baseUrl.pathname !== "/" ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new AppError("Delhivery environment and API base URL do not match.", 503);
  }
  return createDelhiveryClient({
    baseUrl: baseUrl.toString(),
    token: env.delhiveryApiToken,
  });
}

module.exports = {
  ENDPOINTS,
  createDelhiveryClient,
  getDefaultDelhiveryClient,
  safeCarrierMessage,
};
