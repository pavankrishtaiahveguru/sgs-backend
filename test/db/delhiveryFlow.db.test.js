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

  // ===================== Admin shipment workflow (mocked Delhivery) =====================
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const shipmentRows = (orderId) => pool.query("SELECT * FROM order_shipments WHERE order_id=$1", [orderId]).then((r) => r.rows);
  const manifestCalls = () => calls.filter((c) => c.path === "/api/cmu/create.json").length;
  const rateCalls = () => calls.filter((c) => c.path.includes("/invoice/charges/"));
  const orderStatusOf = async (id) => (await one("SELECT shipping_status FROM orders WHERE id=$1", [id])).shipping_status;

  test("serviceability: success returns the Surface rate for the stored weight and enables booking", async () => {
    const { order } = await placedOrder({ quantity: 2, weight: 300 });
    await markPaid(order.id);
    calls.length = 0;
    const result = await delhiveryService.checkOrderServiceability(order.id, bookingClient());
    assert.equal(result.serviceable, true);
    assert.equal(result.ready_to_book, true);
    assert.deepEqual(result.blockers, []);
    assert.equal(result.shipping_mode, "Surface");
    assert.equal(result.package_weight_grams, 600);
    assert.equal(result.pickup_location, "Test Pickup");
    assert.deepEqual(result.rate, { available: true, amount: "91.50", reason: null, currency: "INR", weight_grams: 600, approximate: true });
    // exact request mapping: destination from the saved order, origin from configuration, grams, Surface
    const pin = calls.find((c) => c.path === "/c/api/pin-codes/json/");
    assert.equal(pin.query.filter_codes, "500001");
    assert.deepEqual(rateCalls()[0].query, { md: "S", cgm: "600", o_pin: "400001", d_pin: "500001", ss: "Delivered" });
    assert.equal(manifestCalls(), 0, "checking never books");
    assert.equal((await shipmentRows(order.id)).length, 0);
  });

  test("serviceability: an unserviceable destination reports the reason, requests no rate and blocks booking", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    calls.length = 0; // placing the order requested a checkout rate
    globalThis.fetch = async (url) => {
      calls.push({ path: new URL(url).pathname });
      return json({ delivery_codes: [{ postal_code: { pin: 500001, pre_paid: "N", cod: "N", remarks: "Embargo - no service" } }] });
    };
    const result = await delhiveryService.checkOrderServiceability(order.id, bookingClient());
    assert.equal(result.serviceable, false);
    assert.equal(result.ready_to_book, false);
    assert.equal(result.reason, "Embargo - no service");
    assert.ok(result.blockers.includes("Embargo - no service"));
    assert.equal(result.rate.available, false);
    assert.equal(rateCalls().length, 0);
  });

  test("serviceability: an invalid saved pincode is refused before any Delhivery call", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    const row = await one("SELECT shipping_address FROM orders WHERE id=$1", [order.id]);
    const bad = { ...row.shipping_address, postal_code: "5000" };
    await pool.query("UPDATE orders SET shipping_address=$2 WHERE id=$1", [order.id, JSON.stringify(bad)]);
    calls.length = 0;
    await assert.rejects(delhiveryService.checkOrderServiceability(order.id, bookingClient()), (e) => e.statusCode === 400 && /pincode/i.test(e.message));
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 400);
    assert.equal(calls.length, 0);
  });

  test("serviceability: a Delhivery authentication failure is reported as a clear error, never as available", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    globalThis.fetch = async () => json({ detail: "Invalid token" }, 401);
    await assert.rejects(
      delhiveryService.checkOrderServiceability(order.id, bookingClient()),
      (e) => e.statusCode === 502 && /token|authentication/i.test(e.message) && !/fake-test-token/.test(e.message),
    );
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()));
    assert.equal(await shipmentRows(order.id).then((r) => r.length), 0, "a refused booking attempt before reservation leaves no shipment");
  });

  test("serviceability: a rate API failure blocks the pre-booking check with its reason but never fakes a charge", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    for (const rate of [() => json({ detail: "boom" }, 500), () => json({ detail: "no" }, 403), () => { throw Object.assign(new Error("t"), { name: "AbortError" }); }, () => json([{ total_amount: 0 }])]) {
      globalThis.fetch = delhiveryMock({ rate });
      const result = await delhiveryService.checkOrderServiceability(order.id, bookingClient());
      assert.equal(result.serviceable, true);
      assert.equal(result.rate.available, false);
      assert.equal(result.rate.amount, null);
      assert.equal(result.ready_to_book, false);
      assert.ok(result.blockers.length === 1 && result.blockers[0] === result.rate.reason);
    }
  });

  test("serviceability and booking: a missing stored weight blocks both, with no manifest call", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    await pool.query("UPDATE orders SET package_weight_grams=NULL WHERE id=$1", [order.id]);
    calls.length = 0;
    const result = await delhiveryService.checkOrderServiceability(order.id, bookingClient());
    assert.equal(result.ready_to_book, false);
    assert.equal(result.package_weight_grams, null);
    assert.ok(result.blockers.some((b) => /weight/i.test(b)));
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 400 && /weight/i.test(e.message));
    assert.equal(manifestCalls(), 0);
    assert.equal((await shipmentRows(order.id)).length, 0);
  });

  test("the manifest needs no package dimensions: none are sent and orders without dimensions book normally", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    await delhiveryService.createOrderShipment(order.id, bookingClient());
    const sent = JSON.stringify(calls.find((c) => c.path === "/api/cmu/create.json").manifest);
    assert.equal(/length|width|height|dimension/i.test(sent), false);
  });

  test("an order not placed with Delhivery Surface cannot be checked or booked", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    await pool.query("UPDATE orders SET shipping_service='DTDC_STANDARD' WHERE id=$1", [order.id]);
    calls.length = 0;
    await assert.rejects(delhiveryService.checkOrderServiceability(order.id, bookingClient()), (e) => e.statusCode === 409);
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 409);
    assert.equal(calls.length, 0);
    assert.equal((await shipmentRows(order.id)).length, 0);
  });

  test("concurrent booking requests create exactly one shipment and send one manifest", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    globalThis.fetch = delhiveryMock({
      manifest: async (data) => {
        await sleep(40);
        return json({ success: true, packages: [{ status: "Success", waybill: (lastAwb = nextAwb()), refnum: data.shipments[0].order }] });
      },
    });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => delhiveryService.createOrderShipment(order.id, bookingClient())));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    for (const r of results.filter((x) => x.status === "rejected")) assert.equal(r.reason.statusCode, 409);
    assert.equal(manifestCalls(), 1);
    const rows = await shipmentRows(order.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].creation_status, "CREATED");
    assert.equal(rows[0].awb, lastAwb);
  });

  test("a booking timeout becomes UNKNOWN, blocks blind retries, and is reconciled with the real waybill", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    const adminId = (await one("INSERT INTO admins (name, email, password_hash) VALUES ('A',$1,'x') RETURNING id", [`adm-${randomBytes(3).toString("hex")}@example.test`])).id;
    globalThis.fetch = delhiveryMock({ manifest: () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); } });
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 504 && /did not confirm/i.test(e.message));
    let row = (await shipmentRows(order.id))[0];
    assert.equal(row.creation_status, "UNKNOWN");
    assert.equal(row.awb, null);
    // no automatic or manual re-booking until a person reconciles
    globalThis.fetch = delhiveryMock();
    calls.length = 0;
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 409);
    assert.equal(manifestCalls(), 0);
    const resolved = await delhiveryService.resolveUnknownOrderShipment(order.id, adminId, { awb: `WB${sfx}OK1`.toUpperCase(), reason: "Found in the Delhivery panel" });
    assert.equal(resolved.creation_status, "CREATED");
    row = (await shipmentRows(order.id))[0];
    assert.equal(row.awb, `WB${sfx}OK1`.toUpperCase());
  });

  test("a refused booking can be retried safely, reusing the one shipment record", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    globalThis.fetch = delhiveryMock({ manifest: () => json({ success: false, rmk: "bad", packages: [{ status: "Fail", remarks: ["Invalid pickup location"] }] }) });
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 422 && /Invalid pickup location/.test(e.message));
    assert.equal((await shipmentRows(order.id))[0].creation_status, "FAILED");
    globalThis.fetch = delhiveryMock();
    const shipment = await delhiveryService.createOrderShipment(order.id, bookingClient());
    const rows = await shipmentRows(order.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].creation_status, "CREATED");
    assert.equal(rows[0].awb, shipment.awb);
    // and never overwritten afterwards
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 409);
    assert.equal((await shipmentRows(order.id))[0].awb, shipment.awb);
  });

  test("if saving fails after Delhivery booked, the waybill is reported, parked as UNKNOWN and recoverable", async () => {
    const repository = require("../../src/repositories/orderTrackingRepository");
    const { order } = await placedOrder();
    await markPaid(order.id);
    const adminId = (await one("INSERT INTO admins (name, email, password_hash) VALUES ('A',$1,'x') RETURNING id", [`adm-${randomBytes(3).toString("hex")}@example.test`])).id;
    const original = repository.finishShipmentCreation;
    const originalError = console.error;
    const logged = [];
    console.error = (line) => logged.push(String(line));
    repository.finishShipmentCreation = async () => { throw new Error("database unavailable"); };
    let failure;
    try {
      await delhiveryService.createOrderShipment(order.id, bookingClient()).catch((error) => { failure = error; });
    } finally {
      repository.finishShipmentCreation = original;
      console.error = originalError;
    }
    assert.ok(failure, "the admin is told it did not save");
    assert.equal(failure.statusCode, 500);
    assert.ok(failure.message.includes(lastAwb), "the waybill is in the message");
    assert.match(failure.message, /do not book again/i);
    assert.ok(logged.some((line) => line.includes("delhivery_booking_not_saved") && line.includes(lastAwb)));
    assert.equal(logged.join("").includes("fake-test-token"), false);
    const row = (await shipmentRows(order.id))[0];
    assert.equal(row.creation_status, "UNKNOWN");
    assert.ok(row.last_error.includes(lastAwb));
    // no second manifest, and the waybill can be recorded through reconciliation
    calls.length = 0;
    await assert.rejects(delhiveryService.createOrderShipment(order.id, bookingClient()), (e) => e.statusCode === 409);
    assert.equal(manifestCalls(), 0);
    const recovered = await delhiveryService.resolveUnknownOrderShipment(order.id, adminId, { awb: lastAwb, reason: "Saved from the booking error message" });
    assert.equal(recovered.creation_status, "CREATED");
    assert.equal((await shipmentRows(order.id))[0].awb, lastAwb);
  });

  test("label download: a real PDF is validated and returned; every invalid response is refused and retryable", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    await assert.rejects(delhiveryService.getOrderShippingLabelPdf(order.id, bookingClient()), (e) => e.statusCode === 404);
    const { awb } = await delhiveryService.createOrderShipment(order.id, bookingClient());
    const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(400, 0x20), Buffer.from("\n%%EOF\n")]);
    const before = await one("SELECT creation_status, awb FROM order_shipments WHERE order_id=$1", [order.id]);
    const labelFetch = (response, record = []) => async (url, options) => {
      record.push({ url: String(url), options });
      if (response instanceof Error) throw response;
      return response();
    };
    const reply = (body, { status = 200, type = "application/pdf", headers = {} } = {}) =>
      () => new Response(body, { status, headers: { ...(type ? { "content-type": type } : {}), ...headers } });

    const record = [];
    const good = await delhiveryService.getOrderShippingLabelPdf(order.id, bookingClient(), { fetchImpl: labelFetch(reply(pdf), record) });
    assert.equal(good.bytes.subarray(0, 5).toString("latin1"), "%PDF-");
    assert.equal(good.bytes.length, pdf.length);
    assert.equal(good.filename, `delhivery-label-${awb}.pdf`);
    assert.equal(record[0].url, "https://bucket.s3.amazonaws.com/label.pdf");
    assert.equal(record[0].options.redirect, "manual");
    // S3 may call a PDF generic binary; the signature still has to be right
    const generic = await delhiveryService.getOrderShippingLabelPdf(order.id, bookingClient(), { fetchImpl: labelFetch(reply(pdf, { type: "binary/octet-stream" })) });
    assert.equal(generic.bytes.length, pdf.length);

    const refused = [
      ["HTML error page", reply("<html>denied</html>".padEnd(300, " "), { type: "text/html" }), 502],
      ["JSON error", reply(JSON.stringify({ message: "expired" }).padEnd(300, " "), { type: "application/json" }), 502],
      ["not a PDF despite a generic type", reply(Buffer.alloc(400, 0x41), { type: "application/octet-stream" }), 502],
      ["empty body", reply("", { type: "application/pdf" }), 502],
      ["truncated", reply("%PDF-", { type: "application/pdf" }), 502],
      ["expired link (403)", reply("denied", { status: 403, type: "application/xml" }), 502],
      ["redirect", reply(null, { status: 302, type: null, headers: { location: "https://evil.example/x.pdf" } }), 502],
      ["oversized", reply(pdf, { headers: { "content-length": String(50 * 1024 * 1024) } }), 502],
      ["network failure", new TypeError("fetch failed"), 502],
      ["timeout", Object.assign(new Error("aborted"), { name: "AbortError" }), 504],
    ];
    for (const [name, response, status] of refused) {
      await assert.rejects(
        delhiveryService.getOrderShippingLabelPdf(order.id, bookingClient(), { fetchImpl: labelFetch(response) }),
        (e) => e.statusCode === status && !/amazonaws|X-Amz|Signature/i.test(e.message),
        name,
      );
    }
    // nothing about the shipment changed, and the same download works on retry
    assert.deepEqual(await one("SELECT creation_status, awb FROM order_shipments WHERE order_id=$1", [order.id]), before);
    const retry = await delhiveryService.getOrderShippingLabelPdf(order.id, bookingClient(), { fetchImpl: labelFetch(reply(pdf)) });
    assert.equal(retry.bytes.length, pdf.length);
    // Delhivery returning no label link at all is also a clear error, not a fake label
    globalThis.fetch = async () => json({ packages_found: 0, packages: [] });
    await assert.rejects(delhiveryService.getOrderShippingLabelPdf(order.id, bookingClient(), { fetchImpl: labelFetch(reply(pdf)) }), (e) => e.statusCode === 502);
  });

  test("booking does not ship the order or send a shipped email; tracking finds the AWB and ships it once, deduplicated", async () => {
    const { order } = await placedOrder();
    await markPaid(order.id);
    const { awb } = await delhiveryService.createOrderShipment(order.id, bookingClient());
    // AWB generated and manifest booked -> still not shipped, nothing emailed
    assert.equal(await orderStatusOf(order.id), "CONFIRMED");
    assert.equal((await one("SELECT COUNT(*)::int n FROM email_notifications WHERE order_id=$1 AND template_key='ORDER_SHIPPED'", [order.id])).n, 0);
    const history = await one("SELECT COUNT(*)::int n FROM order_status_history WHERE order_id=$1 AND status='SHIPPED'", [order.id]);
    assert.equal(history.n, 0);

    const scan = {
      Shipment: { AWB: awb, Status: { Status: "In Transit", StatusType: "UD", StatusDateTime: "2026-12-10T10:01:00" } },
    };
    const first = await delhiveryService.processScanPush(scan);
    assert.equal(first.quarantined, false, "Scan Push identifies the shipment by the stored AWB");
    assert.equal(first.order_status, "SHIPPED");
    assert.equal(await orderStatusOf(order.id), "SHIPPED");
    const replay = await delhiveryService.processScanPush(scan);
    assert.equal(replay.duplicate, true);
    assert.equal((await one("SELECT COUNT(*)::int n FROM shipment_tracking_events WHERE order_id=$1", [order.id])).n, 1);
    assert.equal((await one("SELECT COUNT(*)::int n FROM email_notifications WHERE order_id=$1 AND template_key='ORDER_SHIPPED'", [order.id])).n, 1);
  });
}
