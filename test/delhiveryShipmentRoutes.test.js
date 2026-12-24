// Access control and response shape for the admin Delhivery shipment endpoints.
// No database, network or real Delhivery call: the service layer is stubbed.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { env } = require("../src/config/env");
const delhiveryService = require("../src/services/delhiveryService");
const adminRepository = require("../src/repositories/adminRepository");
const controller = require("../src/controllers/delhiveryController");

if (!env.jwtSecret) env.jwtSecret = "unit-test-only-jwt-secret-not-for-production";
const ORDER = "00000000-0000-4000-8000-000000000001";
const ENDPOINTS = [
  ["POST", `/api/admin/orders/${ORDER}/shipping/serviceability`],
  ["POST", `/api/admin/orders/${ORDER}/shipping/shipments`],
  ["PATCH", `/api/admin/orders/${ORDER}/shipping/resolve-unknown`],
  ["GET", `/api/admin/orders/${ORDER}/shipping/label`],
  ["GET", `/api/admin/orders/${ORDER}/shipping/label/download`],
];

let server;
let baseUrl;
const stubbed = [];
const restores = [];
before(async () => {
  server = require("../src/app").listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  // Any call that slipped past authorization would hit these and fail the test.
  for (const name of ["checkOrderServiceability", "createOrderShipment", "getOrderShippingLabel", "getOrderShippingLabelPdf", "resolveUnknownOrderShipment"]) {
    const original = delhiveryService[name];
    delhiveryService[name] = async () => {
      stubbed.push(name);
      throw new Error(`${name} must not run without administrator authorization`);
    };
    restores.push(() => { delhiveryService[name] = original; });
  }
});
after(() => {
  restores.forEach((restore) => restore());
  server.close();
});

async function call(method, url, headers = {}) {
  return fetch(baseUrl + url, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : "{}" });
}

test("every Delhivery shipment endpoint rejects requests with no session", async () => {
  for (const [method, url] of ENDPOINTS) {
    assert.equal((await call(method, url)).status, 401, `${method} ${url}`);
  }
  assert.deepEqual(stubbed, []);
});

test("a customer session cannot use any admin Delhivery shipment action", async () => {
  const customer = jwt.sign({ sub: "11111111-1111-4111-8111-111111111111", type: "customer", role: "customer" }, env.jwtSecret);
  for (const [method, url] of ENDPOINTS) {
    // Customers authenticate with the customer cookie/bearer token; both are refused here.
    for (const headers of [{ authorization: `Bearer ${customer}` }, { cookie: `sgs_auth_token=${customer}` }]) {
      const response = await call(method, url, headers);
      assert.ok([401, 403].includes(response.status), `${method} ${url} -> ${response.status}`);
    }
  }
  assert.deepEqual(stubbed, []);
});

test("an inactive or unknown admin account is refused", async () => {
  const original = adminRepository.findById;
  adminRepository.findById = async () => null;
  try {
    const ghost = jwt.sign({ sub: "22222222-2222-4222-8222-222222222222", type: "admin", role: "admin" }, env.jwtSecret);
    for (const [method, url] of ENDPOINTS) {
      assert.equal((await call(method, url, { authorization: `Bearer ${ghost}` })).status, 403, `${method} ${url}`);
    }
  } finally {
    adminRepository.findById = original;
  }
  assert.deepEqual(stubbed, []);
});

test("label download sends a PDF attachment with safe headers", async () => {
  const bytes = Buffer.from("%PDF-1.4\n" + "x".repeat(200));
  const sent = {};
  const response = {
    set(headers) { Object.assign(sent, headers); return this; },
    status(code) { sent.status = code; return this; },
    send(body) { sent.body = body; },
  };
  const original = delhiveryService.getOrderShippingLabelPdf;
  delhiveryService.getOrderShippingLabelPdf = async () => ({ bytes, filename: "delhivery-label-WB1.pdf" });
  try {
    await new Promise((resolve, reject) => {
      controller.downloadLabel({ params: { id: ORDER } }, response, (error) => (error ? reject(error) : resolve()));
      const wait = setInterval(() => { if (sent.body) { clearInterval(wait); resolve(); } }, 5);
    });
  } finally {
    delhiveryService.getOrderShippingLabelPdf = original;
  }
  assert.equal(sent.status, 200);
  assert.equal(sent["Content-Type"], "application/pdf");
  assert.equal(sent["Content-Disposition"], 'attachment; filename="delhivery-label-WB1.pdf"');
  assert.equal(sent["Cache-Control"], "no-store");
  assert.equal(sent["X-Content-Type-Options"], "nosniff");
  assert.equal(sent["Content-Length"], String(bytes.length));
  assert.equal(sent.body.subarray(0, 5).toString(), "%PDF-");
});
