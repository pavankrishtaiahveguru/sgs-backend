const { env } = require("../config/env");
const { getDefaultDelhiveryClient } = require("./delhiveryClient");
const { verifyServiceability } = require("./delhiveryService");

const MAX_CACHE_ENTRIES = 500;
const PINCODE_PATTERN = /^\d{6}$/;
const cache = new Map();
const inFlight = new Map();

function unavailable(reason) {
  return { available: false, amount: null, reason };
}

function parseShippingCharge(response) {
  if (!Array.isArray(response) || response.length !== 1) return null;
  const total = response[0]?.total_amount;
  if (typeof total !== "number" || !Number.isFinite(total)) return null;
  const paise = Math.round(total * 100);
  return Number.isSafeInteger(paise) && paise > 0 ? paise : null;
}

function failureReason(error) {
  if ([401, 403].includes(error?.providerStatus)) {
    return "Delhivery rejected the request for this store's account.";
  }
  if (error?.statusCode === 504) return "Delhivery shipping quote timed out.";
  if (error?.providerStatus >= 500) return "Delhivery is temporarily unavailable.";
  return "Delhivery availability could not be verified.";
}

async function requestQuote(client, { origin, destination, weightGrams, mode, status, paymentMode }) {
  const serviceability = verifyServiceability(
    await client.checkPincode(destination),
    destination,
    paymentMode,
  );
  if (!serviceability.serviceable) {
    return unavailable(`Delhivery ${paymentMode} delivery is not available for this pincode.`);
  }
  // The documented rate parameters carry no payment mode, so a COD price
  // cannot be calculated and the prepaid price must not stand in for it.
  if (paymentMode === "COD") {
    return unavailable("Delhivery COD shipping rates are not supported.");
  }
  const amountPaise = parseShippingCharge(
    await client.getShippingCharges({
      mode,
      weightGrams,
      originPincode: origin,
      destinationPincode: destination,
      status,
    }),
  );
  if (amountPaise === null) {
    return unavailable("Delhivery returned an invalid shipping rate.");
  }
  return { available: true, amount: (amountPaise / 100).toFixed(2), reason: null };
}

async function quoteDelhivery(
  {
    destinationPincode,
    totalWeightGrams,
    missingWeightProducts = [],
    paymentMode = "Prepaid",
    mode = "S",
    status = "Delivered",
  },
  { client, now = Date.now } = {},
) {
  const origin = env.delhiveryOriginPincode || "";
  if (!origin) return unavailable("Delhivery origin pincode is not configured.");
  if (!PINCODE_PATTERN.test(origin)) {
    return unavailable("Delhivery origin pincode is invalid.");
  }
  const destination = String(destinationPincode || "").trim();
  if (!PINCODE_PATTERN.test(destination)) {
    return unavailable("A valid destination pincode is required for Delhivery.");
  }
  if (missingWeightProducts.length) {
    return unavailable(`Product weight is missing for: ${missingWeightProducts.join(", ")}.`);
  }
  if (!Number.isFinite(totalWeightGrams) || totalWeightGrams <= 0) {
    return unavailable("A valid product weight is required for a Delhivery quote.");
  }
  if (!["Prepaid", "COD"].includes(paymentMode)) {
    return unavailable("This payment method is not supported for Delhivery.");
  }

  let delhiveryClient = client;
  if (!delhiveryClient) {
    try {
      delhiveryClient = getDefaultDelhiveryClient();
    } catch {
      return unavailable("Delhivery is not configured on the server.");
    }
  }

  // cgm is an integer number of grams; round fractions up.
  const input = {
    origin,
    destination,
    weightGrams: Math.ceil(totalWeightGrams),
    mode,
    status,
    paymentMode,
  };
  const key = JSON.stringify([env.delhiveryEnvironment, ...Object.values(input)]);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now()) return { ...cached.quote };
  cache.delete(key);

  // Identical concurrent requests share one lookup.
  if (!inFlight.has(key)) {
    const lookup = requestQuote(delhiveryClient, input)
      .then((quote) => {
        const ttlMs = env.delhiveryRateCacheTtlSeconds * 1000;
        if (quote.available && ttlMs > 0) {
          if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
          // Fixed expiry: reading an entry never extends its life.
          cache.set(key, { quote, expiresAt: now() + ttlMs });
        }
        return quote;
      })
      .catch((error) => unavailable(failureReason(error)))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, lookup);
  }
  return { ...(await inFlight.get(key)) };
}

function clearDelhiveryQuoteCache() {
  cache.clear();
  inFlight.clear();
}

module.exports = { quoteDelhivery, parseShippingCharge, clearDelhiveryQuoteCache };
