const { randomUUID } = require("node:crypto");
const AppError = require("../../utils/appError");
const { getDtdcConfig } = require("./dtdcConfig");

function sanitizeText(value) {
  return typeof value === "string" ? value.replace(/[\r\n]+/g, " ").trim() : "";
}

const trackingAuthCache = new Map();

function getTrackingCacheKey(config) {
  return [
    config.environment || "unknown",
    config.trackingApiBaseUrl || "",
    config.username || "",
  ].join("|");
}

function resetTrackingAuthCacheForTests() {
  trackingAuthCache.clear();
}

function createDtdcClient({
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
  diagnosticsWriter = null,
  config = getDtdcConfig(),
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new AppError("The server does not support outbound HTTP requests.", 503);
  }

  const cacheKey = getTrackingCacheKey(config);

  async function authenticateTracking(context = {}, options = {}) {
    const forceCredentials = options.forceCredentials === true;
    if (!config.trackingApiBaseUrl) {
      throw new AppError("DTDC tracking is not configured on the server.", 503);
    }
    const cached = trackingAuthCache.get(cacheKey);
    if (cached?.token) {
      if (!cached.expiresAt || Date.now() < cached.expiresAt) {
        if (!forceCredentials || cached.staticToken !== true) {
          return cached.token;
        }
      }
      trackingAuthCache.delete(cacheKey);
    }
    if (forceCredentials) {
      if (!config.username || !config.password) {
        throw new AppError(
          "DTDC static tracking token was rejected and username/password reauthentication is not configured.",
          502,
        );
      }
    } else if (config.trackingToken) {
      trackingAuthCache.set(cacheKey, {
        token: config.trackingToken,
        expiresAt: null,
        staticToken: true,
      });
      return config.trackingToken;
    }
    if (!config.username || !config.password) {
      throw new AppError(
        "DTDC tracking credentials are not configured on the server.",
        503,
      );
    }
    if (trackingAuthCache.has(cacheKey) && trackingAuthCache.get(cacheKey)?.promise) {
      return trackingAuthCache.get(cacheKey).promise;
    }
    const authenticationPromise = (async () => {
      const base = config.trackingApiBaseUrl.replace(/\/+$/, "");
      const url = new URL(`${base}/dtdc-api/api/dtdc/authenticate`);
      url.searchParams.set("username", config.username);
      url.searchParams.set("password", config.password);
      const response = await request({
        operationName: "TRACKING_AUTHENTICATE",
        url,
        method: "GET",
        sensitiveValues: [config.password, config.username],
        context,
      });
      let trackingToken = null;
      if (!response?.data && typeof response?.token !== "string") {
        const plainText = response.buffer
          ? response.buffer.toString("utf8").trim()
          : "";
        const unwrappedText =
          plainText.length >= 2 && plainText.startsWith('"') && plainText.endsWith('"')
            ? plainText.slice(1, -1)
            : plainText;
        trackingToken =
          typeof response?.access_token === "string"
            ? response.access_token
            : typeof response === "string"
              ? response
              : unwrappedText &&
                  !unwrappedText.toLowerCase().includes("error")
                ? unwrappedText
                : null;
      } else {
        trackingToken =
          response.data?.token ||
          response.data?.accessToken ||
          response.token ||
          response.access_token ||
          null;
      }
      if (!trackingToken) {
        throw new AppError("DTDC tracking authentication did not return a token.", 502);
      }
      const refreshSeconds = Number(config.trackingTokenRefreshSeconds);
      const expiresAt =
        Number.isFinite(refreshSeconds) && refreshSeconds > 0
          ? Date.now() + refreshSeconds * 1000
          : null;
      trackingAuthCache.set(cacheKey, { token: trackingToken, expiresAt });
      return trackingToken;
    })();
    trackingAuthCache.set(cacheKey, { promise: authenticationPromise });
    try {
      return await authenticationPromise;
    } catch (error) {
      trackingAuthCache.delete(cacheKey);
      throw error;
    }
  }

  function invalidateTrackingToken() {
    trackingAuthCache.delete(cacheKey);
  }

  async function request({
    operationName,
    url,
    method = "GET",
    jsonBody,
    headers = {},
    sensitiveValues = [],
    context = {},
    accept = "application/json",
  }) {
    const requestId = context.requestId || randomUUID();
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const requestHeaders = {
      Accept: accept,
      ...headers,
    };
    if (jsonBody !== undefined) {
      requestHeaders["Content-Type"] = "application/json";
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: requestHeaders,
        body: jsonBody === undefined ? undefined : JSON.stringify(jsonBody),
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = error?.name === "AbortError";
      await writeDiagnostic({
        operationName,
        requestId,
        context,
        startedAt,
        httpStatus: null,
        success: false,
        errorCode: timedOut ? "TIMEOUT" : error?.code || "NETWORK_ERROR",
        errorMessage: timedOut
          ? "DTDC request timed out."
          : "Unable to reach DTDC.",
        responsePayload: null,
        requestPayload: jsonBody,
        sensitiveValues,
      });
      const networkError = new AppError(
        timedOut ? "DTDC request timed out." : "Unable to reach DTDC.",
        timedOut ? 504 : 502,
      );
      networkError.providerOutcomeUnknown = true;
      throw networkError;
    } finally {
      clearTimeout(timer);
    }

    const contentType = response.headers.get("content-type") || "";
    const raw = await response.arrayBuffer();
    const success = response.ok;
    let data = null;
    if (contentType.includes("application/json")) {
      try {
        data = JSON.parse(Buffer.from(raw).toString("utf8"));
      } catch {
        await writeDiagnostic({
          operationName,
          requestId,
          context,
          startedAt,
          httpStatus: response.status,
          success: false,
          errorCode: "MALFORMED_JSON",
          errorMessage: "DTDC returned unreadable JSON.",
          responsePayload: null,
          requestPayload: jsonBody,
          sensitiveValues,
        });
        const malformedError = new AppError("DTDC returned an unreadable JSON response.", 502);
        malformedError.providerOutcomeUnknown = true;
        throw malformedError;
      }
    }
    if (!success) {
      const providerMessage = sanitizeText(
        data?.message || data?.error || data?.status || "",
      ).slice(0, 300);
      await writeDiagnostic({
        operationName,
        requestId,
        context,
        startedAt,
        httpStatus: response.status,
        success: false,
        errorCode:
          response.status === 401 || response.status === 403
            ? "AUTHENTICATION_FAILED"
            : data?.code || data?.errorCode || `HTTP_${response.status}`,
        errorMessage:
          providerMessage || `DTDC request failed with HTTP ${response.status}.`,
        responsePayload: data,
        requestPayload: jsonBody,
        sensitiveValues,
      });
      const authError = new AppError(
        providerMessage || `DTDC request failed with HTTP ${response.status}.`,
        502,
      );
      authError.authenticationFailure =
        response.status === 401 || response.status === 403;
      // The HTTP status lets callers tell a definite rejection (4xx: DTDC did
      // not process the request) from an unknown outcome (5xx).
      authError.httpStatus = response.status;
      throw authError;
    }
    await writeDiagnostic({
      operationName,
      requestId,
      context,
      startedAt,
      httpStatus: response.status,
      success: true,
      errorCode: null,
      errorMessage: null,
      responsePayload: data,
      requestPayload: jsonBody,
      sensitiveValues,
    });
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      contentType,
      data,
      buffer: Buffer.from(raw),
    };
  }

  async function writeDiagnostic(entry) {
    if (!diagnosticsWriter) return;
    try {
      await diagnosticsWriter({
        operationName: entry.operationName,
        requestId: entry.requestId,
        requestTimestamp: new Date(entry.startedAt),
        orderId: entry.context.orderId,
        orderNumber: entry.context.orderNumber,
        httpMethod: entry.context.httpMethod || "POST",
        endpointPath: entry.context.endpointPath || "internal/dtdc",
        environment: config.environment || "unknown",
        requestPayload: entry.requestPayload,
        responsePayload: entry.responsePayload,
        httpStatus: entry.httpStatus,
        success: entry.success,
        errorCode: entry.errorCode,
        errorMessage: entry.errorMessage,
        durationMs: Date.now() - entry.startedAt,
        sensitiveValues: entry.sensitiveValues,
      });
    } catch (error) {
      console.error(JSON.stringify({
        event: "dtdc_diagnostics_writer_failed",
        operation: entry.operationName,
        errorCode: error.code || error.name || "DIAGNOSTICS_WRITER_ERROR",
      }));
    }
  }

  function apiUrl(baseUrl, path) {
    if (!baseUrl) throw new AppError("DTDC API base URL is not configured.", 503);
    return new URL(path, `${baseUrl.replace(/\/+$/, "")}/`);
  }

  return Object.freeze({
    request,
    authenticateTracking,
    invalidateTrackingToken,
    apiUrl,
  });
}

module.exports = { createDtdcClient, resetTrackingAuthCacheForTests };
