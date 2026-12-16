const { ZodError } = require("zod");
const { failure } = require("../utils/apiResponse");
const AppError = require("../utils/appError");
const { env } = require("../config/env");
const {
  sanitizeErrorText,
} = require("../utils/delhiveryDiagnosticsSanitizer");

function classifyError(error) {
  if (error instanceof ZodError) return "VALIDATION_ERROR";
  if (error instanceof AppError) return "APPLICATION_ERROR";
  if (["23505", "23503", "23001"].includes(error?.code)) return "CONSTRAINT_ERROR";
  if (
    ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET",
      "57P01", "57P02", "57P03", "08000", "08006",
      "DATABASE_CONFIGURATION_ERROR"].includes(error?.code)
  ) return "DATABASE_ERROR";
  if (error?.name === "JsonWebTokenError") return "AUTH_ERROR";
  return "INTERNAL_ERROR";
}

function setCorsHeaders(request, response) {
  const origin = request.get("origin");
  if (!origin) return;
  const allowed = new Set([
    ...env.frontendUrls,
    ...env.corsAllowedOrigins,
  ]);
  if (allowed.has(origin)) {
    response.set("Access-Control-Allow-Origin", origin);
    response.set("Vary", "Origin");
    if (env.cookieSecure || env.nodeEnv === "production") {
      response.set("Access-Control-Allow-Credentials", "true");
    }
  }
}

function notFound(request, _response, next) {
  next(new AppError(`Route ${request.method} ${request.path} was not found.`, 404));
}

function errorHandler(error, request, response, _next) {
  if (response.headersSent) return;
  setCorsHeaders(request, response);

  const requestId = request.requestId || null;
  const classification = classifyError(error);
  const safeDetail = sanitizeErrorText(error.message, [
    env.databaseUrl,
    env.jwtSecret,
  ])?.slice(0, 500) || null;
  console.error(JSON.stringify({
    event: "api_error",
    requestId,
    endpoint: `${request.method} ${request.originalUrl || request.path}`,
    errorCode: error.code || error.name || "INTERNAL_ERROR",
    classification,
    detail: classification === "INTERNAL_ERROR" ? null : safeDetail,
  }));

  if (error instanceof ZodError) {
    const errors = error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    }));
    failure(response, "Invalid request.", 400, errors);
    return;
  }

  if (error instanceof AppError) {
    failure(response, error.message, error.statusCode, error.errors);
    return;
  }

  if (error.code === "23505") {
    failure(response, "A record with the provided unique value already exists.", 409);
    return;
  }
  // PostgreSQL 18 reports ON DELETE RESTRICT violations as 23001, not 23503.
  if (error.code === "23503" || error.code === "23001") {
    failure(response, "The requested record is in use or does not exist.", 409);
    return;
  }
  if (classification === "DATABASE_ERROR") {
    failure(
      response,
      "The database is temporarily unavailable.",
      error.statusCode === 503 ? 503 : 502,
    );
    return;
  }

  failure(response, "An unexpected server error occurred.", 500);
}

module.exports = { notFound, errorHandler };
