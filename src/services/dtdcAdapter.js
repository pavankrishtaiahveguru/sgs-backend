const AppError = require("../utils/appError");

// DTDC Standard is the only DTDC service SGS offers.
const DTDC_STANDARD_SERVICE = "DTDC_STANDARD";
const DTDC_SERVICES = Object.freeze({
  [DTDC_STANDARD_SERVICE]: "DTDC Standard",
});

const OPERATIONS = Object.freeze([
  "checkServiceability",
  "getQuote",
  "createShipment",
  "getLabel",
  "requestPickup",
  "getTrackingUpdates",
  "cancelShipment",
]);

function assertService(service) {
  if (!Object.hasOwn(DTDC_SERVICES, service)) {
    throw new AppError("Unsupported DTDC delivery service.", 400);
  }
}

function normalizePincode(pincode) {
  const normalized = String(pincode || "").trim();
  if (!/^\d{6}$/.test(normalized)) {
    throw new AppError("A valid six-digit pincode is required for DTDC.", 400);
  }
  return normalized;
}

function normalizeWeightToGrams(weight, unit, quantity = 1) {
  const numericWeight = Number(weight);
  if (
    !Number.isFinite(numericWeight) ||
    numericWeight <= 0 ||
    !Number.isSafeInteger(quantity) ||
    quantity <= 0 ||
    !["g", "kg"].includes(unit)
  ) {
    return null;
  }
  const grams = numericWeight * (unit === "kg" ? 1000 : 1) * quantity;
  return Number.isFinite(grams) && grams > 0 ? grams : null;
}

function normalizeDtdcServiceability(response, pincode) {
  const expectedPincode = normalizePincode(pincode);
  if (
    !response ||
    typeof response !== "object" ||
    response.pincode !== expectedPincode ||
    typeof response.serviceable !== "boolean"
  ) {
    throw new AppError("DTDC serviceability response is invalid.", 502);
  }
  return {
    pincode: expectedPincode,
    serviceable: response.serviceable,
    reason: response.serviceable
      ? null
      : (typeof response.reason === "string" && response.reason.trim()) ||
        "DTDC has not confirmed delivery to this pincode.",
  };
}

function normalizeDtdcQuote(response, service) {
  assertService(service);
  if (!response || typeof response !== "object" || response.serviceable !== true) {
    return {
      service,
      service_name: DTDC_SERVICES[service],
      available: false,
      reason:
        (typeof response?.reason === "string" && response.reason.trim()) ||
        "DTDC has not confirmed this service for the destination.",
    };
  }

  const amount = Number(response.amount);
  const expiresAt = new Date(response.expiresAt);
  if (
    response.service !== service ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    response.currency !== "INR" ||
    typeof response.quoteReference !== "string" ||
    !response.quoteReference.trim() ||
    Number.isNaN(expiresAt.getTime()) ||
    expiresAt.getTime() <= Date.now()
  ) {
    throw new AppError("DTDC returned an invalid or expired shipping quote.", 502);
  }

  return {
    service,
    service_name: DTDC_SERVICES[service],
    available: true,
    amount: amount.toFixed(2),
    currency: response.currency,
    quote_reference: response.quoteReference.trim(),
    expires_at: expiresAt.toISOString(),
  };
}

function normalizeDtdcShipment(response) {
  if (
    !response ||
    typeof response !== "object" ||
    typeof response.awb !== "string" ||
    !/^[a-z0-9-]{4,120}$/i.test(response.awb.trim())
  ) {
    throw new AppError("DTDC did not return a valid AWB.", 502);
  }
  return {
    awb: response.awb.trim(),
    provider_reference:
      typeof response.providerReference === "string"
        ? response.providerReference.trim() || null
        : null,
    metadata:
      response.metadata && typeof response.metadata === "object"
        ? response.metadata
        : {},
  };
}

function createDtdcAdapter({ service, operations = {} }) {
  assertService(service);

  const invoke = async (operation, input) => {
    const handler = operations[operation];
    if (typeof handler !== "function") {
      throw new AppError(
        `DTDC ${DTDC_SERVICES[service]} ${operation} is not configured.`,
        503,
      );
    }
    return handler(input);
  };

  return Object.freeze({
    service,
    serviceName: DTDC_SERVICES[service],
    async checkServiceability(pincode, input = {}) {
      const expectedPincode = normalizePincode(pincode);
      return normalizeDtdcServiceability(
        await invoke("checkServiceability", { ...input, pincode: expectedPincode }),
        expectedPincode,
      );
    },
    async getQuote(input) {
      return normalizeDtdcQuote(
        await invoke("getQuote", input),
        service,
      );
    },
    async createShipment(input) {
      return normalizeDtdcShipment(await invoke("createShipment", input));
    },
    async getLabel(input) {
      return invoke("getLabel", input);
    },
    async requestPickup(input) {
      return invoke("requestPickup", input);
    },
    async getTrackingUpdates(input) {
      return invoke("getTrackingUpdates", input);
    },
    async cancelShipment(input) {
      return invoke("cancelShipment", input);
    },
  });
}

async function quoteDtdcServices({
  adapters = {},
  originPincode,
  destinationPincode,
  totalWeightGrams,
  dimensions = null,
  standardServiceConfigured = true,
}) {
  const services = Object.keys(DTDC_SERVICES);
  const origin = /^\d{6}$/.test(String(originPincode || "").trim())
    ? String(originPincode).trim()
    : null;
  const destination = normalizePincode(destinationPincode);

  return Promise.all(
    services.map(async (service) => {
      const adapter = adapters[service];
      const unavailable = (reason) => ({
        service,
        service_name: DTDC_SERVICES[service],
        available: false,
        reason,
      });

      if (!origin) {
        return unavailable("DTDC origin pincode is not configured.");
      }
      if (!standardServiceConfigured) {
        return unavailable("DTDC Standard service type is not configured.");
      }
      if (!Number.isFinite(totalWeightGrams) || totalWeightGrams <= 0) {
        return unavailable("Product weight is required for a DTDC quote.");
      }
      if (!adapter) {
        return unavailable(
          "DTDC API documentation and account credentials are not configured.",
        );
      }

      try {
        const serviceability = await adapter.checkServiceability(destination, {
          originPincode: origin,
          service,
        });
        if (!serviceability.serviceable) {
          return unavailable(
            serviceability.reason || "DTDC does not service this destination.",
          );
        }

        return await adapter.getQuote({
          originPincode: origin,
          destinationPincode: destination,
          totalWeightGrams,
          dimensions,
        });
      } catch (error) {
        const message =
          error instanceof AppError && error.statusCode === 503
            ? "DTDC API documentation and account credentials are not configured."
            : ["ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(error?.code)
              ? "DTDC shipping quote timed out."
              : ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND"].includes(
                    error?.code,
                  )
                ? "DTDC shipping quote could not reach the provider."
                : "DTDC availability could not be verified.";
        return unavailable(message);
      }
    }),
  );
}

module.exports = {
  DTDC_STANDARD_SERVICE,
  DTDC_SERVICES,
  OPERATIONS,
  createDtdcAdapter,
  normalizeWeightToGrams,
  normalizeDtdcServiceability,
  normalizeDtdcQuote,
  normalizeDtdcShipment,
  quoteDtdcServices,
};
