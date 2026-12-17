const assert = require("node:assert/strict");
const test = require("node:test");
const { env, validateDelhiveryEnvironment } = require("../src/config/env");
const { createDelhiveryClient } = require("../src/services/delhiveryClient");
const {
  quoteDelhivery,
  parseShippingCharge,
  clearDelhiveryQuoteCache,
} = require("../src/services/delhiveryQuoteService");

const TOKEN = "unit-test-token-value";
const original = { ...env };

test.beforeEach(() => {
  clearDelhiveryQuoteCache();
  Object.assign(env, {
    delhiveryEnvironment: "production",
    delhiveryOriginPincode: "400001",
    delhiveryRateCacheTtlSeconds: 120,
  });
});
test.after(() => Object.assign(env, original));

function reply(body, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

function pincodeBody(pin, flags = {}) {
  return {
    delivery_codes: [{ postal_code: { pin: Number(pin), pre_paid: "Y", cod: "Y", remarks: "", ...flags } }],
  };
}

// Mocked Delhivery: records every request and never leaves the process.
function carrier({ rate, serviceability } = {}) {
  const calls = [];
  const client = createDelhiveryClient({
    baseUrl: "https://track.delhivery.com",
    token: TOKEN,
    diagnosticsWriter: async () => {},
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.pathname === "/c/api/pin-codes/json/") {
        const pin = url.searchParams.get("filter_codes");
        return serviceability ? serviceability(pin, options) : reply(pincodeBody(pin));
      }
      return rate ? rate(url, options) : reply([{ total_amount: 65.98 }]);
    },
  });
  const rateCalls = () => calls.filter(({ url }) => url.pathname.includes("/invoice/charges/"));
  return { client, calls, rateCalls };
}

const input = { destinationPincode: "500001", totalWeightGrams: 500 };

test("calls the documented production rate endpoint and returns total_amount", async () => {
  const mock = carrier();
  const quote = await quoteDelhivery(input, { client: mock.client });

  assert.deepEqual(quote, { available: true, amount: "65.98", reason: null });
  const [{ url, options }] = mock.rateCalls();
  assert.equal(url.origin + url.pathname, "https://track.delhivery.com/api/kinko/v1/invoice/charges/.json");
  assert.equal(options.method, "GET");
  assert.equal(options.headers.Authorization, `Token ${TOKEN}`);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    md: "S", cgm: "500", o_pin: "400001", d_pin: "500001", ss: "Delivered",
  });
});

test("rounds fractional grams up", async () => {
  const mock = carrier();
  await quoteDelhivery({ ...input, totalWeightGrams: 250.2 }, { client: mock.client });
  assert.equal(mock.rateCalls()[0].url.searchParams.get("cgm"), "251");
});

test("rejects bad inputs before calling Delhivery", async () => {
  const mock = carrier();
  const cases = [
    [{ destinationPincode: "" }, /destination pincode/],
    [{ destinationPincode: "12AB" }, /destination pincode/],
    [{ totalWeightGrams: null }, /valid product weight/],
    [{ totalWeightGrams: 0 }, /valid product weight/],
    [{ totalWeightGrams: -5 }, /valid product weight/],
    [{ totalWeightGrams: NaN }, /valid product weight/],
    [{ missingWeightProducts: ["Ring", "Bangle"] }, /weight is missing for: Ring, Bangle/],
    [{ paymentMode: "Barter" }, /payment method/],
  ];
  for (const [override, reason] of cases) {
    const quote = await quoteDelhivery({ ...input, ...override }, { client: mock.client });
    assert.equal(quote.available, false);
    assert.match(quote.reason, reason);
  }
  env.delhiveryOriginPincode = undefined;
  assert.match((await quoteDelhivery(input, { client: mock.client })).reason, /origin pincode is not configured/);
  env.delhiveryOriginPincode = "12";
  assert.match((await quoteDelhivery(input, { client: mock.client })).reason, /origin pincode is invalid/);
  assert.equal(mock.calls.length, 0);
});

test("checks prepaid serviceability before requesting a rate", async () => {
  const mock = carrier({ serviceability: (pin) => reply(pincodeBody(pin, { pre_paid: "N" })) });
  const quote = await quoteDelhivery(input, { client: mock.client });
  assert.match(quote.reason, /Prepaid delivery is not available/);
  assert.equal(mock.rateCalls().length, 0);

  const unknown = carrier({ serviceability: () => reply({ delivery_codes: [] }) });
  assert.equal((await quoteDelhivery(input, { client: unknown.client })).available, false);
});

test("checks COD serviceability and never prices COD with the prepaid rate", async () => {
  const blocked = carrier({ serviceability: (pin) => reply(pincodeBody(pin, { cod: "N" })) });
  const notServiceable = await quoteDelhivery({ ...input, paymentMode: "COD" }, { client: blocked.client });
  assert.match(notServiceable.reason, /COD delivery is not available/);

  const open = carrier();
  const serviceable = await quoteDelhivery({ ...input, paymentMode: "COD" }, { client: open.client });
  assert.match(serviceable.reason, /COD shipping rates are not supported/);
  assert.equal(open.rateCalls().length, 0);
});

test("maps provider failures to clear reasons without caching them", async () => {
  const timeout = () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); };
  const cases = [
    [() => reply({ detail: `bad ${TOKEN}` }, 401), /rejected the request/],
    [() => reply({ detail: "denied" }, 403), /rejected the request/],
    [timeout, /timed out/],
    [() => reply("oops", 500), /temporarily unavailable/],
    [() => reply("{}", 503), /temporarily unavailable/],
    [() => reply("<html>", 200), /could not be verified/],
  ];
  for (const [rate, reason] of cases) {
    clearDelhiveryQuoteCache();
    for (const step of [{ rate }, { serviceability: rate }]) {
      const mock = carrier(step);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const quote = await quoteDelhivery(input, { client: mock.client });
        assert.equal(quote.available, false);
        assert.equal(quote.amount, null);
        assert.match(quote.reason, reason);
        assert.equal(quote.reason.includes(TOKEN), false);
      }
      assert.equal(mock.calls.filter(({ url }) => url.pathname.includes("pin-codes")).length, 2);
    }
  }
});

test("accepts only a single positive numeric total_amount, and does not cache others", async () => {
  for (const body of [
    null, {}, [], [{}], [{ total_amount: "65.98" }], [{ total_amount: 0 }],
    [{ total_amount: -1 }], [{ total_amount: 1 }, { total_amount: 2 }],
  ]) {
    assert.equal(parseShippingCharge(body), null);
  }
  assert.equal(parseShippingCharge([{ total_amount: 261.73 }]), 26173);

  const mock = carrier({ rate: () => reply([{ total_amount: 0 }]) });
  assert.match((await quoteDelhivery(input, { client: mock.client })).reason, /invalid shipping rate/);
  await quoteDelhivery(input, { client: mock.client });
  assert.equal(mock.rateCalls().length, 2);
});

test("serves identical quotes from cache until a fixed expiry", async () => {
  let clock = 1_000;
  const mock = carrier();
  const options = { client: mock.client, now: () => clock };

  await quoteDelhivery(input, options);
  clock += 119_000;
  await quoteDelhivery(input, options);
  assert.equal(mock.calls.length, 2);
  clock += 1_000; // the earlier hit must not have extended the entry
  await quoteDelhivery(input, options);
  assert.equal(mock.rateCalls().length, 2);
});

test("shares one lookup between concurrent identical requests", async () => {
  const mock = carrier();
  await Promise.all([1, 2, 3].map(() => quoteDelhivery(input, { client: mock.client })));
  assert.equal(mock.calls.length, 2);
});

test("keeps separate cache entries for every quote input", async () => {
  const mock = carrier();
  const variants = [
    {}, { totalWeightGrams: 1000 }, { destinationPincode: "600001" },
    { mode: "E" }, { status: "RTO" },
  ];
  for (let round = 0; round < 2; round += 1) {
    for (const override of variants) {
      await quoteDelhivery({ ...input, ...override }, { client: mock.client });
    }
  }
  env.delhiveryOriginPincode = "700001";
  await quoteDelhivery(input, { client: mock.client });
  assert.equal(mock.rateCalls().length, variants.length + 1);
});

test("a zero TTL disables caching", async () => {
  env.delhiveryRateCacheTtlSeconds = 0;
  const mock = carrier();
  await quoteDelhivery(input, { client: mock.client });
  await quoteDelhivery(input, { client: mock.client });
  assert.equal(mock.rateCalls().length, 2);
});

test("production requires the complete Delhivery configuration", () => {
  const complete = {
    nodeEnv: "production",
    delhiveryEnvironment: "production",
    delhiveryApiBaseUrl: "https://track.delhivery.com",
    delhiveryApiToken: TOKEN,
    delhiveryPickupLocation: "Test Warehouse",
    delhiveryOriginPincode: "400001",
    delhiveryWebhookToken: "w".repeat(32),
  };
  Object.assign(env, complete);
  assert.doesNotThrow(validateDelhiveryEnvironment);

  for (const key of Object.keys(complete).filter((name) => name.startsWith("delhivery"))) {
    Object.assign(env, complete, { [key]: undefined });
    assert.throws(validateDelhiveryEnvironment, (error) =>
      /incomplete/.test(error.message) && !error.message.includes(TOKEN));
  }
  Object.assign(env, complete, { delhiveryOriginPincode: "4000" });
  assert.throws(validateDelhiveryEnvironment, /six-digit/);
  Object.assign(env, complete, { delhiveryRateCacheTtlSeconds: 301 });
  assert.throws(validateDelhiveryEnvironment, /0 to 300/);

  Object.assign(env, complete, { delhiveryRateCacheTtlSeconds: 120 });
  for (const key of Object.keys(complete).filter((name) => name.startsWith("delhivery"))) env[key] = undefined;
  assert.doesNotThrow(validateDelhiveryEnvironment);

  Object.assign(env, { nodeEnv: "development", delhiveryApiToken: TOKEN });
  assert.doesNotThrow(validateDelhiveryEnvironment);
});
