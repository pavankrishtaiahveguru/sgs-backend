// Database-backed end-to-end Delhivery flow with a mocked Delhivery HTTP API:
// rate quote -> order -> manifest booking -> AWB -> label -> Scan Push tracking.
//
// These tests run ONLY against a dedicated test/staging PostgreSQL database that
// has all migrations applied, and are skipped otherwise:
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db
//
// Safety: the database name must contain "test" or "staging", and the URL must
// differ from the DATABASE_URL configured for the application (which may be
// production). No carrier or Razorpay request is ever made; carrier clients and
// fetch are replaced with fakes that fail the test if called.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID } = require("node:crypto");
const test = require("node:test");

function safetyProblem() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  if (!testUrl) return "SGS_TEST_DATABASE_URL is not set";
  let target;
  try {
    target = new URL(testUrl);
  } catch {
    return "SGS_TEST_DATABASE_URL is not a valid URL";
  }
  if (!/test|staging/i.test(target.pathname.slice(1))) {
    return "the test database name must contain 'test' or 'staging'";
  }
  let configured = process.env.DATABASE_URL;
  try {
    configured =
      configured ||
      require("dotenv").parse(
        fs.readFileSync(path.resolve(__dirname, "../../.env")),
      ).DATABASE_URL;
  } catch {
    // No .env file: nothing to collide with.
  }
  if (configured) {
    try {
      const other = new URL(configured);
      if (
        other.hostname === target.hostname &&
        other.port === target.port &&
        other.pathname === target.pathname
      ) {
        return "refusing to run against the application's configured DATABASE_URL";
      }
    } catch {
      // Unparseable configured URL cannot be the same database.
    }
  }
  return null;
}

const problem = safetyProblem();
if (problem) {
  test("Delhivery flow database tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const orderService = require("../../src/services/orderService");
  const orderRepository = require("../../src/repositories/orderRepository");
  const delhiveryService = require("../../src/services/delhiveryService");
  const { createDelhiveryClient } = require("../../src/services/delhiveryClient");
  const { clearDelhiveryQuoteCache } = require("../../src/services/delhiveryQuoteService");
  const originalFetch = globalThis.fetch;
  const saved = { ...env };
  const sfx = randomBytes(4).toString("hex");
  const fx = {};
  const calls = [];
  let awbCounter = 0;
  const nextAwb = () => `WB${sfx}${++awbCounter}`.toUpperCase();
  let lastAwb = null;
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const address = {
    recipient_name: "Test Buyer",
    mobile: "9000000001",
    address_line_1: "1 Test Street",
    city: "Hyderabad",
    state: "Telangana",
    postal_code: "500001",
  };
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  // Mocked Delhivery. Echoes the order number from the manifest so the
  // response matches what the real API would return for that shipment.
  function delhiveryMock({ rate = () => json([{ total_amount: 91.5 }]), manifest } = {}) {
    return async (url, options = {}) => {
      const u = new URL(url);
      const entry = { path: u.pathname, query: Object.fromEntries(u.searchParams), method: options.method || "GET", body: options.body };
      calls.push(entry);
      if (u.hostname !== "track.delhivery.com") throw new Error(`unexpected host ${u.hostname}`);
      if (u.pathname === "/c/api/pin-codes/json/") {
        const pin = u.searchParams.get("filter_codes");
        return json({ delivery_codes: [{ postal_code: { pin: Number(pin), pre_paid: "Y", cod: "N", remarks: "" } }] });
      }
      if (u.pathname.includes("/invoice/charges/")) return rate(u);
      if (u.pathname === "/api/cmu/create.json") {
        const data = JSON.parse(decodeURIComponent(options.body.split("&data=")[1]));
        entry.manifest = data;
        return manifest ? manifest(data) : json({
          success: true,
          packages: [{ status: "Success", waybill: (lastAwb = nextAwb()), refnum: data.shipments[0].order }],
        });
      }
      if (u.pathname === "/api/p/packing_slip") {
        return json({ packages_found: 1, packages: [{ pdf_download_link: "https://bucket.s3.amazonaws.com/label.pdf" }] });
      }
      throw new Error(`unmocked Delhivery path ${u.pathname}`);
    };
  }

  async function placedOrder({ quantity = 2, weight = 300 } = {}) {
    const product = await one(
      `INSERT INTO products (name, slug, sku, category_id, price, stock, weight, weight_unit, active)
       VALUES ($1,$2,$3,$4,500,50,$5,'g',TRUE) RETURNING id, slug`,
      [`Flow ${randomBytes(2).toString("hex")}`, `flow-${randomBytes(4).toString("hex")}`,
        Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), fx.categoryId, weight],
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const quote = await orderService.buildQuote(
        fx.userId,
        { items: [{ slug: product.slug, quantity }], address, delivery_service: "DELHIVERY_SURFACE" },
        client,
        { requireDeliveryService: true },
      );
      const order = await orderRepository.createOrder({
        userId: fx.userId, guestName: null, guestMobile: null, isGuestOrder: false,
        address: quote.address, subtotal: quote.subtotal, discount: quote.discount,
        shipping: quote.shipping, tax: quote.tax, total: quote.total, couponId: null,
        checkoutFingerprint: randomUUID(),
        reservationExpiresAt: new Date(Date.now() + 20 * 60_000),
        shippingService: quote.shippingService, shippingCarrier: quote.shippingCarrier,
        shippingServiceName: quote.shippingServiceName,
        packageWeightGrams: quote.shipmentWeightGrams, deliveryMethod: quote.deliveryMethod,
      }, client);
      await client.query("COMMIT");
      await pool.query(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
         VALUES ($1,$2,'Flow product',500,$3,$4)`,
        [order.id, product.id, quantity, 500 * quantity],
      );
      return { quote, order };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  const markPaid = (id) =>
    pool.query(
      "UPDATE orders SET payment_status='PAID', shipping_status='CONFIRMED', payment_method='UPI' WHERE id=$1",
      [id],
    );
  const bookingClient = () =>
    createDelhiveryClient({
      baseUrl: "https://track.delhivery.com",
      token: "fake-test-token-not-real",
      diagnosticsWriter: async () => {},
      fetchImpl: globalThis.fetch,
    });

  test.before(async () => {
    fx.categoryId = (await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`C ${sfx}`, `c-${sfx}`])).id;
    fx.userId = (await one(
      "INSERT INTO users (name, email, mobile) VALUES ('F', $1, $2) RETURNING id",
      [`f-${sfx}@example.test`, `9${String(parseInt(sfx, 16)).padStart(9, "0").slice(-9)}`],
    )).id;
    fx.probe = await one(
      `INSERT INTO products (name, slug, sku, category_id, price, stock, weight, weight_unit, active)
       VALUES ('Probe', $1, $2, $3, 100, 50, 200, 'g', TRUE) RETURNING slug`,
      [`probe-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), fx.categoryId],
    );
    Object.assign(env, {
      delhiveryEnvironment: "production",
      delhiveryApiBaseUrl: "https://track.delhivery.com/",
      delhiveryApiToken: "fake-test-token-not-real",
      delhiveryPickupLocation: "Test Pickup",
      delhiveryOriginPincode: "400001",
      delhiveryRateCacheTtlSeconds: 0,
    });
  });
  test.beforeEach(() => {
    calls.length = 0;
    clearDelhiveryQuoteCache();
    globalThis.fetch = delhiveryMock();
  });
  test.after(async () => {
    globalThis.fetch = originalFetch;
    Object.assign(env, saved);
    await pool.end();
  });

  test("the checkout service is Surface end to end: rate md=S, order row, manifest shipping_mode", async () => {
    const { quote, order } = await placedOrder({ quantity: 2, weight: 300 });
    const rate = calls.find((c) => c.path.includes("/invoice/charges/"));
    assert.deepEqual(rate.query, { md: "S", cgm: "600", o_pin: "400001", d_pin: "500001", ss: "Delivered" });
    assert.equal(quote.shipping, "91.50");
    const row = await one("SELECT shipping_service, shipping_carrier, shipping_service_name, package_weight_grams FROM orders WHERE id=$1", [order.id]);
    assert.equal(row.shipping_service, "DELHIVERY_SURFACE");
    assert.equal(row.shipping_carrier, "DELHIVERY");
    assert.equal(row.shipping_service_name, "Surface");
    assert.equal(Number(row.package_weight_grams), 600);

    await markPaid(order.id);
    const shipment = await delhiveryService.createOrderShipment(order.id, bookingClient());
    const manifest = calls.find((c) => c.path === "/api/cmu/create.json").manifest;
    assert.equal(manifest.shipments[0].shipping_mode, "Surface");
    assert.equal(manifest.shipments[0].weight, 600); // same grams that were quoted
    assert.equal(manifest.shipments[0].payment_mode, "Prepaid");
    assert.equal(manifest.pickup_location.name, "Test Pickup");
    assert.equal(shipment.awb, lastAwb);
    const stored = await one("SELECT awb, creation_status FROM order_shipments WHERE order_id=$1", [order.id]);
    assert.equal(stored.creation_status, "CREATED");
    assert.equal(stored.awb, lastAwb);
  });

  test("a second booking is refused and never reaches Delhivery", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    await delhiveryService.createOrderShipment(order.id, bookingClient());
    calls.length = 0;
    await assert.rejects(
      delhiveryService.createOrderShipment(order.id, bookingClient()),
      (error) => error.statusCode === 409,
    );
    assert.equal(calls.filter((c) => c.path === "/api/cmu/create.json").length, 0);
  });

  test("booking: a malformed or unconfirmed manifest response becomes UNKNOWN and blocks rebooking", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    globalThis.fetch = delhiveryMock({ manifest: () => json({ success: true, packages: [] }) });
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()));
    assert.equal((await one("SELECT creation_status FROM order_shipments WHERE order_id=$1", [order.id])).creation_status, "UNKNOWN");
    calls.length = 0;
    await assert.rejects(
      delhiveryService.createOrderShipment(order.id, bookingClient()),
      (error) => error.statusCode === 409,
    );
    assert.equal(calls.filter((c) => c.path === "/api/cmu/create.json").length, 0);
  });

  test("booking: an explicit Delhivery refusal is FAILED and can be corrected", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    globalThis.fetch = delhiveryMock({
      manifest: () => json({ success: false, rmk: "bad", packages: [{ status: "Fail", remarks: ["Invalid pin"] }] }),
    });
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 422);
    assert.equal((await one("SELECT creation_status FROM order_shipments WHERE order_id=$1", [order.id])).creation_status, "FAILED");
  });

  test("unpaid orders are not booked; quotes for unserviceable pincodes are unavailable", async () => {
    const { order } = await placedOrder();
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 409);
    assert.equal(calls.filter((c) => c.path === "/api/cmu/create.json").length, 0);
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname === "/c/api/pin-codes/json/") {
        return json({ delivery_codes: [{ postal_code: { pin: 500001, pre_paid: "N", cod: "N", remarks: "" } }] });
      }
      throw new Error("rate must not be requested for an unserviceable pincode");
    };
    const product = fx.probe;
    const quote = await orderService.buildQuote(null, { items: [{ slug: product.slug, quantity: 1 }], address }, pool, { requireDeliveryService: false });
    assert.equal(quote.deliveryOptions.find((o) => o.service === "DELHIVERY_SURFACE").available, false);
  });

  test("a Delhivery rate failure or timeout makes the service unavailable, not free", async () => {
    for (const rate of [() => json({ detail: "boom" }, 500), () => { throw Object.assign(new Error("x"), { name: "AbortError" }); }, () => json([{ total_amount: 0 }])]) {
      clearDelhiveryQuoteCache();
      globalThis.fetch = delhiveryMock({ rate });
      const product = fx.probe;
      const quote = await orderService.buildQuote(null, { items: [{ slug: product.slug, quantity: 1 }], address }, pool, { requireDeliveryService: false });
      const option = quote.deliveryOptions.find((o) => o.service === "DELHIVERY_SURFACE");
      assert.equal(option.available, false);
      assert.equal(option.amount, null);
    }
  });

  test("label retrieval returns only an https S3 link; AWB-less shipments have no label", async () => {
    const { order } = await placedOrder();
    await assert.rejects(delhiveryService.getOrderShippingLabel(order.id, bookingClient()), (e) => e.statusCode === 404);
    await markPaid(order.id);
    await delhiveryService.createOrderShipment(order.id, bookingClient());
    const label = await delhiveryService.getOrderShippingLabel(order.id, bookingClient());
    assert.equal(label.label_url, "https://bucket.s3.amazonaws.com/label.pdf");
    const request = calls.find((c) => c.path === "/api/p/packing_slip");
    assert.deepEqual(request.query, { wbns: lastAwb, pdf: "true", pdf_size: "A4" });
    // A failed label request changes nothing on the shipment.
    globalThis.fetch = delhiveryMock();
    const before = await one("SELECT creation_status, awb FROM order_shipments WHERE order_id=$1", [order.id]);
    globalThis.fetch = async () => json({ packages: [{ pdf_download_link: "http://evil.example/x.pdf" }] });
    await assert.rejects(delhiveryService.getOrderShippingLabel(order.id, bookingClient()), (e) => e.statusCode === 502);
    assert.deepEqual(await one("SELECT creation_status, awb FROM order_shipments WHERE order_id=$1", [order.id]), before);
  });

  test("Scan Push tracking: Out For Delivery / delivered map in order, RTO never becomes delivered", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    const { awb } = await delhiveryService.createOrderShipment(order.id, bookingClient());
    const scan = (status, type, minute) => ({
      Shipment: { AWB: awb, Status: { Status: status, StatusType: type, StatusDateTime: `2026-12-10T10:${minute}:00` } },
    });
    await delhiveryService.processScanPush(scan("In Transit", "UD", "01"));
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "SHIPPED");
    await delhiveryService.processScanPush(scan("Dispatched", "UD", "02"));
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "OUT_FOR_DELIVERY");
    await delhiveryService.processScanPush(scan("RTO", "DL", "03"));
    assert.notEqual((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "DELIVERED");
    await delhiveryService.processScanPush(scan("Delivered", "DL", "04"));
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "DELIVERED");
    // Replaying a scan adds no history.
    const count = async () => Number((await one("SELECT COUNT(*) AS n FROM shipment_tracking_events WHERE order_id=$1", [order.id])).n);
    const before = await count();
    await delhiveryService.processScanPush(scan("Delivered", "DL", "04"));
    assert.equal(await count(), before);
  });

  test("Scan Push: out-of-order, failed-delivery, unknown-AWB and invalid payloads never mislead the timeline", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    const { awb } = await delhiveryService.createOrderShipment(order.id, bookingClient());
    const scan = (status, type, minute, target = awb) => ({
      Shipment: { AWB: target, Status: { Status: status, StatusType: type, StatusDateTime: `2026-12-10T10:${minute}:00` } },
    });
    const orderStatus = async () =>
      (await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status;
    const shipment = () =>
      one("SELECT latest_status, latest_event_timestamp FROM order_shipments WHERE order_id=$1", [order.id]);

    // Newer event first, then an older one: no downgrade, latest update untouched.
    await delhiveryService.processScanPush(scan("Dispatched", "UD", "30"));
    assert.equal(await orderStatus(), "OUT_FOR_DELIVERY");
    await delhiveryService.processScanPush(scan("In Transit", "UD", "10"));
    assert.equal(await orderStatus(), "OUT_FOR_DELIVERY");
    assert.equal((await shipment()).latest_status, "Dispatched");
    // The older event is still stored as history.
    assert.equal(
      Number((await one("SELECT COUNT(*) AS n FROM shipment_tracking_events WHERE order_id=$1", [order.id])).n),
      2,
    );

    // A failed delivery attempt is an exception and never Delivered.
    await delhiveryService.processScanPush(scan("Undelivered", "UD", "40"));
    assert.equal(await orderStatus(), "OUT_FOR_DELIVERY");
    const failed = await one(
      "SELECT is_exception, normalized_status FROM shipment_tracking_events WHERE order_id=$1 AND delhivery_status='Undelivered'",
      [order.id],
    );
    assert.deepEqual(failed, { is_exception: true, normalized_status: null });

    // Unknown AWB is quarantined, not attached to any order; replay is a duplicate.
    const unknown = await delhiveryService.processScanPush(scan("Delivered", "DL", "50", "UNKNOWN-AWB-9"));
    assert.equal(unknown.quarantined, true);
    assert.equal((await delhiveryService.processScanPush(scan("Delivered", "DL", "50", "UNKNOWN-AWB-9"))).duplicate, true);
    assert.equal(await orderStatus(), "OUT_FOR_DELIVERY");

    // Malformed payloads are rejected without touching the order.
    for (const bad of [null, {}, { Shipment: {} }, scan("Delivered", "DL", "99"), scan("", "DL", "10")]) {
      await assert.rejects(delhiveryService.processScanPush(bad), (e) => e.statusCode === 400);
    }
    assert.equal(await orderStatus(), "OUT_FOR_DELIVERY");

    // Only the explicit Delivered scan completes the order.
    await delhiveryService.processScanPush(scan("Delivered", "DL", "55"));
    assert.equal(await orderStatus(), "DELIVERED");
  });

  test("manual tracking refresh and cancellation are not implemented, and say so", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    await delhiveryService.createOrderShipment(order.id, bookingClient());
    await assert.rejects(delhiveryService.refreshOrderTracking(order.id), (e) => e.statusCode === 501);
    assert.equal(typeof delhiveryService.cancelOrderShipment, "undefined");
  });
}
