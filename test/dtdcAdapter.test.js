const assert = require("node:assert/strict");
const test = require("node:test");
const AppError = require("../src/utils/appError");
const {
  createDtdcAdapter,
  normalizeWeightToGrams,
  normalizeDtdcServiceability,
  normalizeDtdcQuote,
  normalizeDtdcShipment,
  quoteDtdcServices,
} = require("../src/services/dtdcAdapter");

const futureExpiry = () => new Date(Date.now() + 60_000).toISOString();

test("normalizes independently configured Surface and Air quotes", async () => {
  const requested = [];
  const makeAdapter = (service, amount) =>
    createDtdcAdapter({
      service,
      operations: {
        checkServiceability: async ({ pincode }) => ({
          pincode,
          serviceable: true,
        }),
        getQuote: async () => {
          requested.push(service);
          return {
            service,
            serviceable: true,
            amount,
            currency: "INR",
            quoteReference: `${service}-quote`,
            expiresAt: futureExpiry(),
          };
        },
      },
    });

  const options = await quoteDtdcServices({
    adapters: {
      DTDC_SURFACE: makeAdapter("DTDC_SURFACE", "87.50"),
      DTDC_AIR: makeAdapter("DTDC_AIR", 145),
    },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: 1250,
  });

  assert.deepEqual(requested, ["DTDC_SURFACE", "DTDC_AIR"]);
  assert.deepEqual(
    options.map(({ service, available, amount, service_name }) => ({
      service,
      available,
      amount,
      service_name,
    })),
    [
      {
        service: "DTDC_SURFACE",
        available: true,
        amount: "87.50",
        service_name: "DTDC Surface",
      },
      {
        service: "DTDC_AIR",
        available: true,
        amount: "145.00",
        service_name: "DTDC Air",
      },
    ],
  );
});

test("keeps Air available when the independent Surface rate request fails", async () => {
  const makeAdapter = (service, failQuote = false) =>
    createDtdcAdapter({
      service,
      operations: {
        checkServiceability: async ({ pincode }) => ({
          pincode,
          serviceable: true,
        }),
        getQuote: async () => {
          if (failQuote) throw Object.assign(new Error("provider failure"), {
            code: "ETIMEDOUT",
          });
          return {
            service,
            serviceable: true,
            amount: 125,
            currency: "INR",
            quoteReference: `${service}-quote`,
            expiresAt: futureExpiry(),
          };
        },
      },
    });

  const options = await quoteDtdcServices({
    adapters: {
      DTDC_SURFACE: makeAdapter("DTDC_SURFACE", true),
      DTDC_AIR: makeAdapter("DTDC_AIR"),
    },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: 500,
  });

  assert.equal(options[0].available, false);
  assert.equal(options[0].reason, "DTDC shipping quote timed out.");
  assert.equal(options[1].available, true);
  assert.equal(options[1].amount, "125.00");
});

test("converts product weights to grams after multiplying ordered quantity", () => {
  assert.equal(normalizeWeightToGrams(250, "g", 3), 750);
  assert.equal(normalizeWeightToGrams("0.4", "kg", 2), 800);
  assert.equal(normalizeWeightToGrams(null, null, 2), null);
  assert.equal(normalizeWeightToGrams(0, "g", 2), null);
});

test("requires a serviceability result for the exact destination pincode", () => {
  assert.deepEqual(
    normalizeDtdcServiceability(
      { pincode: "400001", serviceable: false, reason: "Not available" },
      "400001",
    ),
    {
      pincode: "400001",
      serviceable: false,
      reason: "Not available",
    },
  );
  assert.throws(
    () =>
      normalizeDtdcServiceability(
        { pincode: "400002", serviceable: true },
        "400001",
      ),
    (error) => error instanceof AppError && error.statusCode === 502,
  );
});

test("rejects malformed or expired DTDC quotes", () => {
  assert.throws(
    () =>
      normalizeDtdcQuote(
        {
          service: "DTDC_SURFACE",
          serviceable: true,
          amount: 10,
          currency: "INR",
          quoteReference: "surface-1",
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
        "DTDC_SURFACE",
      ),
    (error) => error instanceof AppError && error.statusCode === 502,
  );
  assert.equal(
    normalizeDtdcQuote(
      { serviceable: false, reason: "Route unavailable" },
      "DTDC_AIR",
    ).available,
    false,
  );
});

test("normalizes DTDC shipment references and requires an AWB", () => {
  assert.deepEqual(
    normalizeDtdcShipment({
      awb: "DTDC-123456",
      providerReference: "manifest-123",
      metadata: { accepted: true },
    }),
    {
      awb: "DTDC-123456",
      provider_reference: "manifest-123",
      metadata: { accepted: true },
    },
  );
  assert.throws(
    () => normalizeDtdcShipment({ providerReference: "manifest-123" }),
    (error) => error instanceof AppError && error.statusCode === 502,
  );
});

test("does not claim DTDC services are available without configuration or confirmation", async () => {
  const missingConfiguration = await quoteDtdcServices({
    originPincode: null,
    destinationPincode: "400001",
    totalWeightGrams: 500,
  });
  assert.ok(missingConfiguration.every((service) => !service.available));

  let quoteCalled = false;
  const unavailableAdapter = createDtdcAdapter({
    service: "DTDC_SURFACE",
    operations: {
      checkServiceability: async ({ pincode }) => ({
        pincode,
        serviceable: false,
        reason: "Destination is not serviceable.",
      }),
      getQuote: async () => {
        quoteCalled = true;
      },
    },
  });
  const options = await quoteDtdcServices({
    adapters: { DTDC_SURFACE: unavailableAdapter },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: 500,
  });

  assert.equal(options[0].available, false);
  assert.equal(options[0].reason, "Destination is not serviceable.");
  assert.equal(quoteCalled, false);
});

test("reports an unavailable service when weight or carrier operations are missing", async () => {
  const missingWeight = await quoteDtdcServices({
    adapters: {
      DTDC_SURFACE: createDtdcAdapter({ service: "DTDC_SURFACE" }),
    },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: null,
  });
  assert.match(missingWeight[0].reason, /weight is required/i);

  const adapter = createDtdcAdapter({ service: "DTDC_AIR" });
  await assert.rejects(
    adapter.getQuote({}),
    (error) => error instanceof AppError && error.statusCode === 503,
  );
});
