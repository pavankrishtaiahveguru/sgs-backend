// Shipment, pickup and webhook behaviour. The database is an in-memory stand-in
// and every Delhivery response is mocked; nothing leaves the process.
const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const express = require("express");

const { env } = require("../src/config/env");
const pool = require("../src/config/database");
const app = require("../src/app");
const diagnosticsRepository = require("../src/repositories/delhiveryDiagnosticsRepository");
const repository = require("../src/repositories/orderTrackingRepository");
const service = require("../src/services/delhiveryService");
const controller = require("../src/controllers/delhiveryController");
const { createDelhiveryClient } = require("../src/services/delhiveryClient");
const { createDelhiveryWebhookGuards } = require("../src/middlewares/delhiveryWebhookMiddleware");
const { errorHandler } = require("../src/middlewares/errorMiddleware");

const WEBHOOK_TOKEN = "unit-test-webhook-token-0123456789abcdef";
const ORDER_NUMBER = "SGS-TEST-1";
const ADMIN = randomUUID();
let db;
let diagnostics;

function fakeDatabase() {
  const state = { shipments: [], pickups: [], events: new Set(), queries: [] };
  state.query = async (sql, values = []) => {
    state.queries.push(sql);
    const rows = (list = []) => ({ rows: list, rowCount: list.length });
    const pickup = (id) => state.pickups.find((row) => row.id === id);
    const linked = (id) => state.shipments.filter(
      (row) => row.pickup_request_id === id && row.pickup_status !== "COMPLETED",
    );

    if (sql.includes("SELECT id FROM delhivery_pickup_requests")) {
      return rows(state.pickups.filter((row) => ["REQUESTING", "CREATED", "UNKNOWN"].includes(row.status)));
    }
    if (sql.includes("SELECT s.id, s.order_id, s.provider")) {
      // Returns every carrier on purpose, to exercise the server-side check.
      return rows(state.shipments.filter((row) => row.pickup_status === "NOT_REQUESTED"));
    }
    if (sql.includes("INSERT INTO delhivery_pickup_requests")) {
      const row = {
        id: randomUUID(), status: "REQUESTING", expected_package_count: values[3],
        provider_reference: null, response_metadata: JSON.parse(values[5]), updated_at: new Date(),
      };
      state.pickups.push(row);
      return rows([{ ...row }]);
    }
    if (sql.includes("SET pickup_request_id = $1")) {
      for (const row of state.shipments.filter((item) => values[1].includes(item.id))) {
        Object.assign(row, { pickup_request_id: values[0], pickup_status: "REQUESTING" });
      }
      return rows();
    }
    if (sql.includes("SET pickup_request_id = NULL")) {
      for (const row of linked(values[0])) {
        Object.assign(row, { pickup_request_id: null, pickup_status: "NOT_REQUESTED" });
      }
      return rows();
    }
    if (sql.includes("SET pickup_status = $2")) {
      for (const row of linked(values[0])) row.pickup_status = values[1];
      return rows();
    }
    if (sql.includes("SELECT status, updated_at FROM delhivery_pickup_requests")) {
      return rows(pickup(values[0]) ? [{ ...pickup(values[0]) }] : []);
    }
    if (sql.includes("UPDATE delhivery_pickup_requests") && sql.includes("status = 'REQUESTING'")) {
      const row = pickup(values[0]);
      if (row?.status !== "REQUESTING") return rows();
      Object.assign(row, { status: values[1], provider_reference: values[2] });
      Object.assign(row.response_metadata, JSON.parse(values[3]));
      return rows([{ id: row.id }]);
    }
    if (sql.includes("UPDATE delhivery_pickup_requests") && sql.includes("'{resolutions}'")) {
      const row = pickup(values[0]);
      row.status = values[1];
      row.provider_reference = values[2] ?? row.provider_reference;
      (row.response_metadata.resolutions ||= []).push(...JSON.parse(values[3]));
      return rows();
    }
    if (sql.includes("FROM delhivery_pickup_requests")) return rows(state.pickups);
    if (sql.includes("WHERE s.awb = $1")) {
      return rows([{
        id: "s1", order_id: "o1", awb: values[0], payment_status: "PAID",
        shipping_status: "PROCESSING", pickup_request_id: null,
      }]);
    }
    if (sql.includes("INSERT INTO shipment_tracking_events")) {
      if (state.events.has(values[4])) return rows();
      state.events.add(values[4]);
      return rows([{ id: randomUUID() }]);
    }
    return rows();
  };
  return state;
}

function parcel(overrides = {}) {
  return {
    id: randomUUID(), order_id: randomUUID(), provider: "DELHIVERY",
    shipping_carrier: "DELHIVERY", shipping_service: "DELHIVERY_SURFACE",
    delivery_method: "CARRIER", pickup_status: "NOT_REQUESTED", pickup_request_id: null,
    ...overrides,
  };
}

test.beforeEach((t) => {
  Object.assign(env, {
    delhiveryPickupLocation: "Test Warehouse",
    delhiveryWebhookToken: WEBHOOK_TOKEN,
    delhiveryWebhookAuthHeader: "x-delhivery-webhook-auth",
  });
  db = fakeDatabase();
  diagnostics = [];
  t.mock.method(pool, "query", db.query);
  t.mock.method(pool, "connect", async () => ({ query: db.query, release() {} }));
  t.mock.method(diagnosticsRepository, "createOperation", async (entry) => diagnostics.push(entry));
});

function carrier(reply) {
  const calls = [];
  const client = createDelhiveryClient({
    baseUrl: "https://track.delhivery.com",
    token: "unit-test-token-value",
    diagnosticsWriter: async () => {},
    fetchImpl: async (url) => {
      calls.push(url.pathname);
      if (url.pathname.includes("pin-codes")) {
        return Response.json({ delivery_codes: [{ postal_code: { pin: 500001, pre_paid: "Y", remarks: "" } }] });
      }
      return reply();
    },
  });
  return { client, calls };
}

const timeout = () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); };
const status = (code, body = { detail: "nope" }) => () => Response.json(body, { status: code });
const manifest = (pkg = {}, top = {}) => ({
  success: true,
  packages: [{ status: "Success", waybill: "1234567890", refnum: ORDER_NUMBER, remarks: [""], ...pkg }],
  ...top,
});

// ---- Shipment creation -----------------------------------------------------

function shipmentRepository(t) {
  const record = { outcome: null, message: null, awb: null };
  const settle = (outcome) => async (_id, message) => Object.assign(record, { outcome, message });
  t.mock.method(repository, "getShipmentOrder", async () => ({
    id: "order-1", order_number: ORDER_NUMBER, payment_status: "PAID", payment_method: "upi",
    shipping_status: "CONFIRMED", shipping_carrier: "DELHIVERY", shipping_service: "DELHIVERY_SURFACE",
    delivery_method: "CARRIER", package_weight_grams: 250, total_amount: "100.00",
    shipping_address: {
      recipient_name: "Test Person", mobile: "9999999999", address_line_1: "1 Test Street",
      city: "Test City", state: "Telangana", postal_code: "500001", country: "India",
    },
    items: [{ name: "Ring", product_name: "Ring", quantity: 1 }],
  }));
  t.mock.method(repository, "reserveShipmentCreation", async () => ({ id: "attempt-1" }));
  t.mock.method(repository, "markShipmentFailed", settle("FAILED"));
  t.mock.method(repository, "markShipmentOutcomeUnknown", settle("UNKNOWN"));
  t.mock.method(repository, "finishShipmentCreation", async (_id, { awb, responseMetadata }) => {
    Object.assign(record, { outcome: "CREATED", awb, responseMetadata });
    return { awb, creation_status: "CREATED" };
  });
  t.mock.method(repository, "getUnmatchedEventsByAwb", async () => []);
  return record;
}

test("a confirmed manifest response creates the shipment and keeps the response", async (t) => {
  const record = shipmentRepository(t);
  const shipment = await service.createOrderShipment("order-1", carrier(() => Response.json(manifest())).client);

  assert.equal(shipment.awb, "1234567890");
  assert.equal(record.outcome, "CREATED");
  assert.equal(record.responseMetadata.manifest_response.success, true);
});

const manifestCases = [
  ["a rejected package is FAILED and retryable even with a waybill", () => Response.json(manifest({ status: "Fail", remarks: ["Pincode invalid"] }, { success: false })), "FAILED", 422],
  ["a refused request is FAILED", status(401), "FAILED", 422],
  ["a duplicate-order rejection is UNKNOWN", () => Response.json(manifest({ status: "Fail", remarks: "Duplicate order id" }, { success: false })), "UNKNOWN", 502],
  ["a waybill without success is not CREATED", () => Response.json(manifest({}, { success: false })), "UNKNOWN", 502],
  ["an unrecognised package status is UNKNOWN", () => Response.json(manifest({ status: "Pending" })), "UNKNOWN", 502],
  ["a missing AWB is UNKNOWN", () => Response.json(manifest({ waybill: "" })), "UNKNOWN", 502],
  ["a malformed AWB is UNKNOWN", () => Response.json(manifest({ waybill: "<bad>" })), "UNKNOWN", 502],
  ["another order's reference is UNKNOWN", () => Response.json(manifest({ refnum: "OTHER" })), "UNKNOWN", 502],
  ["a bare waybill field is UNKNOWN", () => Response.json({ waybill: "1234567890" }), "UNKNOWN", 502],
  ["an empty package list is UNKNOWN", () => Response.json({ success: false, packages: [], rmk: "internal Error" }), "UNKNOWN", 502],
  ["an unreadable response is UNKNOWN", () => new Response("<html>"), "UNKNOWN", 502],
  ["a server error is UNKNOWN", status(500), "UNKNOWN", 502],
  ["a timeout is UNKNOWN", timeout, "UNKNOWN", 504],
];

for (const [name, reply, outcome, statusCode] of manifestCases) {
  test(`shipment creation: ${name}`, async (t) => {
    const record = shipmentRepository(t);
    const mock = carrier(reply);
    await assert.rejects(
      service.createOrderShipment("order-1", mock.client),
      (error) => error.statusCode === statusCode,
    );
    assert.equal(record.outcome, outcome);
    assert.equal(record.awb, null);
    assert.equal(mock.calls.filter((path) => path.includes("cmu")).length, 1);
  });
}

test("a duplicate shipment request never reaches Delhivery", async (t) => {
  for (const creationStatus of ["IN_PROGRESS", "CREATED", "UNKNOWN"]) {
    db = fakeDatabase();
    const base = db.query;
    const query = async (sql, values) => {
      if (sql.includes("FROM orders WHERE id = $1 FOR UPDATE")) {
        return { rows: [{ id: "order-1", payment_status: "PAID", shipping_status: "CONFIRMED", shipping_carrier: "DELHIVERY" }] };
      }
      if (sql.includes("SELECT creation_status, provider")) {
        return { rows: [{ creation_status: creationStatus, provider: "DELHIVERY" }] };
      }
      return base(sql, values);
    };
    t.mock.method(pool, "connect", async () => ({ query, release() {} }));
    await assert.rejects(
      repository.reserveShipmentCreation("order-1", "fingerprint"),
      (error) => error.statusCode === 409,
    );
  }
});

// ---- Pickup ----------------------------------------------------------------

function pickupInput(extra = {}) {
  const tomorrow = new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return { adminId: ADMIN, pickupDate: tomorrow, pickupTime: "12:00", ...extra };
}
const booked = () => Response.json({ pickup_id: 4323300 }, { status: 201 });
const resolve = (id, outcome, extra = {}) => service.resolvePickupRequest(
  id, ADMIN, { outcome, reason: "Checked in the Delhivery panel", ...extra },
);

test("a confirmed pickup is recorded and blocks a second booking", async () => {
  db.shipments.push(parcel());
  const mock = carrier(booked);
  const result = await service.requestPickup(pickupInput(), mock.client);

  assert.equal(result.status, "CREATED");
  assert.equal(result.provider_reference, "4323300");
  assert.equal(db.shipments[0].pickup_status, "REQUESTED");
  db.shipments.push(parcel());
  await assert.rejects(service.requestPickup(pickupInput(), mock.client), /already open/);
  assert.equal(mock.calls.length, 1);
});

test("a refused pickup is FAILED, keeps its history and can be requested again", async () => {
  db.shipments.push(parcel());
  const refused = carrier(status(401, { pickup_location: "Invalid Pickup Location" }));
  await assert.rejects(service.requestPickup(pickupInput(), refused.client), (e) => e.statusCode === 422);

  assert.equal(db.pickups[0].status, "FAILED");
  assert.deepEqual(db.pickups[0].response_metadata.shipment_ids, [db.shipments[0].id]);
  assert.equal(db.shipments[0].pickup_status, "NOT_REQUESTED");
  assert.equal(db.shipments[0].pickup_request_id, null);
  await service.requestPickup(pickupInput(), carrier(booked).client);
  assert.equal(db.pickups.length, 2);
});

test("unclear pickup outcomes stay UNKNOWN and are never resent", async () => {
  const replies = [
    timeout, status(500), status(400, { detail: "Pickup already exists" }),
    () => Response.json({}, { status: 201 }), () => new Response("<html>", { status: 201 }),
  ];
  for (const reply of replies) {
    db.pickups.length = 0;
    db.shipments.length = 0;
    db.shipments.push(parcel());
    const mock = carrier(reply);
    await assert.rejects(service.requestPickup(pickupInput(), mock.client), /did not confirm/);
    assert.equal(db.pickups[0].status, "UNKNOWN");
    assert.equal(db.shipments[0].pickup_status, "UNKNOWN");
    db.shipments.push(parcel());
    await assert.rejects(service.requestPickup(pickupInput(), mock.client), /already open/);
    assert.equal(mock.calls.length, 1);
  }
});

test("an administrator can resolve a pickup, with an audit trail", async () => {
  db.shipments.push(parcel());
  await assert.rejects(service.requestPickup(pickupInput(), carrier(timeout).client));
  const { id } = db.pickups[0];

  await assert.rejects(resolve(id, "MAYBE"), (e) => e.statusCode === 400);
  await assert.rejects(service.resolvePickupRequest(id, ADMIN, { outcome: "BOOKED", reason: "" }), /reason/);
  await assert.rejects(resolve("not-a-uuid", "BOOKED"), (e) => e.statusCode === 404);
  await assert.rejects(resolve(randomUUID(), "BOOKED"), (e) => e.statusCode === 404);

  assert.equal((await resolve(id, "BOOKED", { providerReference: "99" })).status, "CREATED");
  assert.equal(db.shipments[0].pickup_status, "REQUESTED");
  await assert.rejects(resolve(id, "BOOKED"), /already recorded/);
  assert.equal((await resolve(id, "COMPLETED")).status, "COMPLETED");
  assert.equal(db.shipments[0].pickup_status, "COMPLETED");
  await assert.rejects(resolve(id, "NOT_BOOKED"), /already closed/);

  assert.deepEqual(
    db.pickups[0].response_metadata.resolutions.map(({ from, outcome, admin_id }) => [from, outcome, admin_id]),
    [["UNKNOWN", "BOOKED", ADMIN], ["CREATED", "COMPLETED", ADMIN]],
  );
});

test("resolving as not booked releases the parcels; recent in-flight requests must wait", async () => {
  db.shipments.push(parcel());
  await assert.rejects(service.requestPickup(pickupInput(), carrier(timeout).client));
  assert.equal((await resolve(db.pickups[0].id, "NOT_BOOKED")).status, "FAILED");
  assert.equal(db.shipments[0].pickup_status, "NOT_REQUESTED");

  Object.assign(db.pickups[0], { status: "REQUESTING", updated_at: new Date() });
  await assert.rejects(resolve(db.pickups[0].id, "NOT_BOOKED"), /ten minutes/);
  db.pickups[0].updated_at = new Date(Date.now() - 11 * 60 * 1000);
  assert.equal((await resolve(db.pickups[0].id, "NOT_BOOKED")).status, "FAILED");
});

// ---- Carrier filtering -----------------------------------------------------

test("a pickup batch contains only Delhivery parcels", async () => {
  const mine = [parcel(), parcel({ shipping_carrier: null, shipping_service: "STANDARD" })];
  const others = [
    parcel({ provider: "DTDC", shipping_carrier: "DTDC", shipping_service: "DTDC_SURFACE" }),
    parcel({ shipping_carrier: "DTDC", shipping_service: "DTDC_AIR" }),
    parcel({ shipping_carrier: "RAPIDO", shipping_service: "RAPIDO_LOCAL", delivery_method: "LOCAL_MANUAL" }),
  ];
  db.shipments.push(...mine, ...others);
  const result = await service.requestPickup(pickupInput(), carrier(booked).client);

  assert.equal(result.expected_package_count, 2);
  assert.deepEqual(result.shipmentIds, mine.map((row) => row.id));
  assert.ok(others.every((row) => row.pickup_status === "NOT_REQUESTED"));
  assert.ok(db.queries.some((sql) => sql.includes("WHERE s.provider = 'DELHIVERY'")));
});

test("selected shipment ids are validated on the server", async () => {
  const [first, second] = [parcel(), parcel()];
  const dtdc = parcel({ provider: "DTDC", shipping_carrier: "DTDC" });
  db.shipments.push(first, second, dtdc);
  const mock = carrier(booked);
  for (const shipmentIds of [[], ["x"], "x", [first.id, first.id], [dtdc.id], [randomUUID()], [first.id, dtdc.id]]) {
    await assert.rejects(service.requestPickup(pickupInput({ shipmentIds }), mock.client), (e) => e.statusCode === 400);
  }
  assert.equal(db.pickups.length, 0);
  assert.equal(mock.calls.length, 0);

  const result = await service.requestPickup(pickupInput({ shipmentIds: [second.id] }), mock.client);
  assert.deepEqual(result.shipmentIds, [second.id]);
  assert.equal(first.pickup_status, "NOT_REQUESTED");
});

// ---- Webhook ---------------------------------------------------------------

const SECRET_TEXT = "PRIVATE-CUSTOMER-DETAIL";
const scan = () => ({
  Shipment: {
    AWB: "1234567890", ReferenceNo: ORDER_NUMBER,
    Status: {
      Status: "In Transit", StatusType: "UD", StatusDateTime: "2026-03-16 10:30:00",
      Instructions: SECRET_TEXT,
    },
  },
});

async function serve(t, application) {
  const server = http.createServer(application);
  await new Promise((done) => server.listen(0, done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return (token, body = JSON.stringify(scan()), path = "/api/webhooks/delhivery/scan-push") =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "x-delhivery-webhook-auth": token } : {}),
      },
      body,
    });
}

function captureLogs(t) {
  const lines = [];
  for (const method of ["log", "info", "warn", "error"]) {
    t.mock.method(console, method, (...args) => lines.push(args.join(" ")));
  }
  return lines;
}

test("webhook rejects missing or wrong authentication without touching the database", async (t) => {
  const lines = captureLogs(t);
  const post = await serve(t, app);
  for (const token of [undefined, "wrong-token"]) {
    assert.equal((await post(token)).status, 401);
    assert.equal((await post(token, "{not json " + SECRET_TEXT)).status, 401);
  }
  assert.equal(db.queries.length, 0);
  assert.equal(diagnostics.length, 0);
  const output = lines.join("\n");
  assert.ok(!output.includes(SECRET_TEXT) && !output.includes("wrong-token"));
});

test("webhook processes a valid event once and logs no body or token", async (t) => {
  const lines = captureLogs(t);
  const post = await serve(t, app);
  const first = await (await post(WEBHOOK_TOKEN)).json();
  const second = await (await post(WEBHOOK_TOKEN)).json();

  assert.equal(first.data.duplicate, false);
  assert.equal(first.data.order_status, "SHIPPED");
  assert.equal(second.data.duplicate, true);
  assert.equal(db.events.size, 1);

  assert.equal((await post(WEBHOOK_TOKEN, "{not json " + SECRET_TEXT)).status, 400);
  assert.equal((await post(WEBHOOK_TOKEN, JSON.stringify({ note: SECRET_TEXT }))).status, 400);

  const logged = lines.join("\n") + JSON.stringify(diagnostics);
  assert.ok(!logged.includes(SECRET_TEXT) && !logged.includes(WEBHOOK_TOKEN));
  assert.ok(diagnostics.every((entry) => !("requestPayload" in entry) && !("responsePayload" in entry)));
  const line = JSON.parse(lines.find((item) => item.includes("webhook_request")));
  assert.deepEqual(Object.keys(line), ["event", "provider", "requestId", "httpStatus", "timestamp"]);
});

test("webhook rate limits failures separately from genuine scans", async (t) => {
  captureLogs(t);
  const limited = express();
  limited.post("/hook", createDelhiveryWebhookGuards({ failureLimit: 2, acceptedLimit: 2 }), controller.scanPush);
  limited.use(errorHandler);
  const post = await serve(t, limited);
  const send = async (token) => (await post(token, JSON.stringify(scan()), "/hook")).status;

  assert.deepEqual([await send("bad"), await send("bad"), await send("bad")], [401, 401, 429]);
  assert.deepEqual([await send(WEBHOOK_TOKEN), await send(WEBHOOK_TOKEN), await send(WEBHOOK_TOKEN)], [200, 200, 429]);
});

test("pickup administration routes require an administrator", async (t) => {
  captureLogs(t);
  const post = await serve(t, app);
  const response = await post(undefined, "{}", "/api/admin/orders/pickup-requests");
  assert.equal(response.status, 401);
});
