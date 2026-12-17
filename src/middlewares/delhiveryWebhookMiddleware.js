const express = require("express");
const rateLimit = require("express-rate-limit");
const delhiveryService = require("../services/delhiveryService");
const AppError = require("../utils/appError");

function createLimiter(limit, windowMs) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler(_request, _response, next) {
      next(new AppError("Too many webhook requests.", 429));
    },
  });
}

// One log line per call, with nothing taken from the headers or body.
function logWebhook(request, response, next) {
  response.on("finish", () => {
    console.info(JSON.stringify({
      event: "webhook_request",
      provider: "DELHIVERY",
      requestId: request.requestId,
      httpStatus: response.statusCode,
      timestamp: new Date().toISOString(),
    }));
  });
  next();
}

// Delhivery documents no signature; it sends the header agreed with the client.
// Authentication comes first so that failed attempts are limited on their own
// and cannot use up the allowance for genuine scans.
function createDelhiveryWebhookGuards({ failureLimit = 20, acceptedLimit = 600 } = {}) {
  const failures = createLimiter(failureLimit, 15 * 60 * 1000);
  const accepted = createLimiter(acceptedLimit, 60 * 1000);
  return [
    logWebhook,
    (request, response, next) => {
      try {
        delhiveryService.authenticateWebhook(request);
      } catch (error) {
        failures(request, response, (limitError) => next(limitError || error));
        return;
      }
      accepted(request, response, next);
    },
    express.json({ limit: "100kb" }),
    (error, _request, _response, next) => {
      next(
        error.type
          ? new AppError("Invalid Delhivery Scan Push payload.", error.status || 400)
          : error,
      );
    },
  ];
}

module.exports = { createDelhiveryWebhookGuards };
