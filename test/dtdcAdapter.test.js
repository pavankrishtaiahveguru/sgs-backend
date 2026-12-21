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
      DTDC_STANDARD: makeAdapter("DTDC_STANDARD", "87.50"),
    },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: 1250,
  });

  assert.deepEqual(requested, ["DTDC_STANDARD"]);
  assert.deepEqual(
    options.map(({ service, available, amount, service_name }) => ({
      service,
      available,
      amount,
      service_name,
    })),
    [
      {
        service: "DTDC_STANDARD",
        available: true,
        amount: "87.50",
        service_name: "DTDC Standard",
      },
    ],
  );
});

test("a DTDC Standard rate timeout makes it unavailable, never free", async () => {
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
      DTDC_STANDARD: makeAdapter("DTDC_STANDARD", true),
    },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: 500,
  });

  assert.equal(options[0].available, false);
  assert.equal(options[0].reason, "DTDC shipping quote timed out.");
  assert.equal(options.length, 1);
  assert.equal(options[0].amount, undefined);
});

test("DTDC Standard is the only DTDC service and stays unavailable until its service type is configured", async () => {
  const { DTDC_SERVICES } = require("../src/services/dtdcAdapter");
  assert.deepEqual(Object.keys(DTDC_SERVICES), ["DTDC_STANDARD"]);
  assert.equal(DTDC_SERVICES.DTDC_STANDARD, "DTDC Standard");
  assert.throws(() => createDtdcAdapter({ service: "DTDC_SURFACE" }), (e) => e.statusCode === 400);
  assert.throws(() => createDtdcAdapter({ service: "DTDC_AIR" }), (e) => e.statusCode === 400);
  let adapterCalled = false;
  const adapter = createDtdcAdapter({
    service: "DTDC_STANDARD",
    operations: { checkServiceability: async () => { adapterCalled = true; } },
  });
  const options = await quoteDtdcServices({
    adapters: { DTDC_STANDARD: adapter },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: 500,
    standardServiceConfigured: false,
  });
  assert.equal(options[0].available, false);
  assert.match(options[0].reason, /service type is not configured/i);
  assert.equal(adapterCalled, false);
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
          service: "DTDC_STANDARD",
          serviceable: true,
          amount: 10,
          currency: "INR",
          quoteReference: "surface-1",
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
        "DTDC_STANDARD",
      ),
    (error) => error instanceof AppError && error.statusCode === 502,
  );
  assert.equal(
    normalizeDtdcQuote(
      { serviceable: false, reason: "Route unavailable" },
      "DTDC_STANDARD",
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
    service: "DTDC_STANDARD",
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
    adapters: { DTDC_STANDARD: unavailableAdapter },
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
      DTDC_STANDARD: createDtdcAdapter({ service: "DTDC_STANDARD" }),
    },
    originPincode: "503111",
    destinationPincode: "400001",
    totalWeightGrams: null,
  });
  assert.match(missingWeight[0].reason, /weight is required/i);

  const adapter = createDtdcAdapter({ service: "DTDC_STANDARD" });
  await assert.rejects(
    adapter.getQuote({}),
    (error) => error instanceof AppError && error.statusCode === 503,
  );
});
