const test = require("node:test");
const assert = require("node:assert/strict");

const { env, getDelhiveryStatus } = require("../src/config/env");
const repository = require("../src/repositories/orderTrackingRepository");
const diagnosticsRepository = require("../src/repositories/delhiveryDiagnosticsRepository");
const service = require("../src/services/delhiveryService");
const {
  quoteDelhivery,
  clearDelhiveryQuoteCache,
} = require("../src/services/delhiveryQuoteService");

const TOKEN = "unit-test-delhivery-token";
const complete = {
  nodeEnv: "production",
  delhiveryEnvironment: "staging",
  delhiveryApiBaseUrl: "https://staging-express.delhivery.com",
  delhiveryApiToken: TOKEN,
  delhiveryPickupLocation: "Test Warehouse",
  delhiveryOriginPincode: "400001",
  delhiveryWebhookAuthHeader: "x-delhivery-webhook-auth",
  delhiveryWebhookToken: "w".repeat(32),
  delhiveryRateCacheTtlSeconds: 0,
};
const broken = [
  ["a missing origin pincode", { delhiveryOriginPincode: undefined }],
  ["a missing API token", { delhiveryApiToken: undefined }],
  ["a missing webhook token", { delhiveryWebhookToken: undefined }],
  ["a wrong API host", { delhiveryApiBaseUrl: "https://example.invalid" }],
  ["a malformed origin pincode", { delhiveryOriginPincode: "4000" }],
];
const rateInput = { destinationPincode: "500001", totalWeightGrams: 500 };
const notConfigured = (error) =>
  error.statusCode === 503 && error.message === "Delhivery is not configured on the server.";

const original = { ...env };
const originalFetch = globalThis.fetch;
const originalRepository = { ...repository };
const originalInsert = diagnosticsRepository.insert;
let calls;

test.beforeEach(() => {
  calls = { fetch: [], repository: [] };
  Object.assign(env, complete);
  clearDelhiveryQuoteCache();
  diagnosticsRepository.insert = async () => {};
  globalThis.fetch = async (url) => {
    calls.fetch.push(url);
    const body = url.pathname.includes("pin-codes")
      ? { delivery_codes: [{ postal_code: { pin: 500001, pre_paid: "Y", cod: "Y", remarks: "" } }] }
      : [{ total_amount: 65.5 }];
    return new Response(JSON.stringify(body), { status: 200 });
  };
  for (const name of Object.keys(originalRepository)) {
    repository[name] = async () => {
      calls.repository.push(name);
      return null;
    };
  }
});

test.after(() => {
  Object.assign(env, original);
  globalThis.fetch = originalFetch;
  Object.assign(repository, originalRepository);
  diagnosticsRepository.insert = originalInsert;
});

for (const [name, override] of broken) {
  test(`Delhivery operations are blocked with ${name}`, async () => {
    Object.assign(env, override);

    const quote = await quoteDelhivery(rateInput);
    assert.equal(quote.available, false);
    assert.equal(quote.amount, null);

    const orderId = "10000000-0000-4000-8000-000000000001";
    await assert.rejects(service.checkOrderServiceability(orderId), notConfigured);
    await assert.rejects(service.createOrderShipment(orderId), notConfigured);
    await assert.rejects(service.getOrderShippingLabel(orderId), notConfigured);
    await assert.rejects(service.requestPickup({
      adminId: orderId, pickupDate: "2030-01-01", pickupTime: "10:00",
    }), notConfigured);

    assert.deepEqual(calls, { fetch: [], repository: [] });
  });
}

test("valid Delhivery settings still reach the carrier", async () => {
  assert.deepEqual(getDelhiveryStatus(), { status: "configured", missing: [], reason: null });
  assert.deepEqual(await quoteDelhivery(rateInput), {
    available: true, amount: "65.50", reason: null,
  });
  assert.equal(calls.fetch.length, 2);
  // Passing the gate, shipment booking goes on to load the order.
  await assert.rejects(service.createOrderShipment("missing"), /Order not found/);
  assert.deepEqual(calls.repository, ["getShipmentOrder"]);
});

test("the status names missing variables and never includes values", () => {
  env.delhiveryOriginPincode = undefined;
  const result = getDelhiveryStatus();
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.missing, ["DELHIVERY_ORIGIN_PINCODE"]);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(JSON.stringify(result).includes(env.delhiveryWebhookToken), false);
});

test("webhook authentication stays enforced whatever else is configured", () => {
  const request = (value) => ({ get: () => value });
  env.delhiveryOriginPincode = undefined;
  assert.throws(() => service.authenticateWebhook(request("wrong")), { statusCode: 401 });
  assert.throws(() => service.authenticateWebhook(request(undefined)), { statusCode: 401 });
  assert.doesNotThrow(() => service.authenticateWebhook(request(complete.delhiveryWebhookToken)));

  for (const token of [undefined, "", "short"]) {
    env.delhiveryWebhookToken = token;
    assert.throws(() => service.authenticateWebhook(request(token)), { statusCode: 503 });
  }
});
