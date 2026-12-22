// Database-backed integration tests for the delivery carrier workflow.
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
  test("carrier workflow database integration tests", { skip: problem }, () => {});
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
  const orderRepository = require("../../src/repositories/orderRepository");
  const orderTrackingRepository = require("../../src/repositories/orderTrackingRepository");
  const delhiveryDiagnostics = require("../../src/repositories/delhiveryDiagnosticsRepository");
  const dtdcDiagnostics = require("../../src/repositories/dtdcDiagnosticsRepository");
  const orderService = require("../../src/services/orderService");
  const delhiveryService = require("../../src/services/delhiveryService");
  const dtdcShipmentService = require("../../src/services/dtdcShipmentService");

  const sfx = randomBytes(4).toString("hex");
  const buyerMobile = `9${String(parseInt(sfx, 16)).padStart(9, "0").slice(-9)}`;
  const fx = {};
  const originalFetch = globalThis.fetch;
  const originalRapidoPincodes = env.rapidoLocalServiceablePincodes;

  async function one(sql, values = []) {
    return (await pool.query(sql, values)).rows[0];
  }

  async function makeOrder({
    carrier,
    service,
    serviceName = null,
    deliveryMethod,
    paymentStatus = "PAID",
    shippingStatus = "CONFIRMED",
    pincode = "503111",
  }) {
    return one(
      `INSERT INTO orders (
         user_id, subtotal, shipping_amount, total_amount, payment_status,
         shipping_status, shipping_address, shipping_carrier, shipping_service,
         shipping_service_name, delivery_method, package_weight_grams
       )
       VALUES ($1, 500, 40, 540, $2, $3, $4, $5, $6, $7, $8, 500)
       RETURNING id, order_number`,
      [
        fx.userId,
        paymentStatus,
        shippingStatus,
        JSON.stringify({
          recipient_name: "Test Buyer",
          mobile: "9000000001",
          address_line_1: "1 Test Street",
          city: "Kamareddy",
          state: "Telangana",
          postal_code: pincode,
          country: "India",
        }),
        carrier,
        service,
        serviceName,
        deliveryMethod,
      ],
    );
  }

  const rapido = () =>
    makeOrder({
      carrier: "RAPIDO",
      service: "RAPIDO_LOCAL",
      serviceName: "Local Kamareddy Delivery",
      deliveryMethod: "LOCAL_MANUAL",
    });
  const dtdc = (service = "DTDC_STANDARD") =>
    makeOrder({
      carrier: "DTDC",
      service,
      serviceName: service === "DTDC_STANDARD" ? "DTDC Standard" : service === "DTDC_AIR" ? "DTDC Air" : "DTDC Surface",
      deliveryMethod: "CARRIER",
    });
  const delhivery = () =>
    makeOrder({
      carrier: "DELHIVERY",
      service: "DELHIVERY_SURFACE",
      serviceName: "Surface",
      deliveryMethod: "CARRIER",
    });
  // Orders placed before migration 029 carry only the migration-027 default.
  const legacy = () =>
    makeOrder({ carrier: null, service: "STANDARD", deliveryMethod: null });

  const count = async (sql, values) => Number((await one(sql, values)).n);
  const shipmentRows = (orderId) =>
    count("SELECT COUNT(*) AS n FROM order_shipments WHERE order_id = $1", [orderId]);
  const operationRows = async (orderId) =>
    (await count(
      "SELECT COUNT(*) AS n FROM delhivery_api_operations WHERE order_id = $1",
      [orderId],
    )) +
    (await count(
      "SELECT COUNT(*) AS n FROM dtdc_api_operations WHERE order_id = $1",
      [orderId],
    ));

  function forbiddenCarrierClient() {
    const calls = [];
    const fail = (name) => async () => {
      calls.push(name);
      throw new Error(`carrier API must not be called: ${name}`);
    };
    return {
      calls,
      checkPincode: fail("checkPincode"),
      createManifest: fail("createManifest"),
      getLabel: fail("getLabel"),
    };
  }

  test.before(async () => {
    const category = await one(
      "INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id",
      [`Cat ${sfx}`, `cat-${sfx}`],
    );
    const randomSku = () =>
      Array.from(randomBytes(5), (byte) => String.fromCharCode(65 + (byte % 26))).join("");
    const product = (slug, price, rapidoPrice, weight) =>
      one(
        `INSERT INTO products (
           name, slug, sku, category_id, price, stock, weight, weight_unit,
           rapido_local_delivery_price, active
         )
         VALUES ($1,$2,$3,$4,$5,10,$6,CASE WHEN $6::NUMERIC IS NULL THEN NULL ELSE 'g' END,$7,TRUE)
         RETURNING id, slug`,
        [`Product ${slug}`, slug, randomSku(), category.id, price, weight, rapidoPrice],
      );
    fx.priced = await product(`priced-${sfx}`, 500, 40, 250);
    fx.unpriced = await product(`unpriced-${sfx}`, 300, null, 100);
    fx.noWeight = await product(`noweight-${sfx}`, 300, 25, null);
    fx.userId = (
      await one(
        "INSERT INTO users (name, email, mobile) VALUES ($1,$2,$3) RETURNING id",
        ["DB Test Buyer", `buyer-${sfx}@example.test`, buyerMobile],
      )
    ).id;
    fx.adminId = (
      await one(
        "INSERT INTO admins (name, email, password_hash) VALUES ($1,$2,'x') RETURNING id",
        ["DB Test Admin", `admin-${sfx}@example.test`],
      )
    ).id;
    env.rapidoLocalServiceablePincodes = ["503111"];
    globalThis.fetch = async () => {
      throw new Error("no real carrier requests in tests");
    };
  });

  test.after(async () => {
    globalThis.fetch = originalFetch;
    env.rapidoLocalServiceablePincodes = originalRapidoPincodes;
    await pool.end();
  });

  test("migrations were applied in filename order with a matching ledger", async () => {
    const files = fs
      .readdirSync(path.resolve(__dirname, "../../src/database/migrations"))
      .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/i.test(name))
      .sort();
    const { rows } = await pool.query(
      "SELECT filename FROM schema_migrations ORDER BY executed_at, filename",
    );
    assert.deepEqual(rows.map((row) => row.filename), files);
    assert.equal(
      (await one("SELECT to_regclass('guest_access_token_revocations') AS t")).t,
      "guest_access_token_revocations",
    );
  });

  test("the database rejects unknown carriers, services and duplicate shipment rows", async () => {
    await assert.rejects(
      makeOrder({ carrier: "FEDEX", service: "RAPIDO_LOCAL", deliveryMethod: "CARRIER" }),
      /orders_shipping_carrier_check|check constraint/i,
    );
    await assert.rejects(
      makeOrder({ carrier: "DTDC", service: "DTDC_SUPERFAST", deliveryMethod: "CARRIER" }),
      /orders_shipping_service_check|check constraint/i,
    );
    const order = await delhivery();
    await orderTrackingRepository.reserveShipmentCreation(order.id, "fp");
    await assert.rejects(
      pool.query(
        `INSERT INTO order_shipments (order_id, external_order_reference, creation_status, request_fingerprint)
         VALUES ($1, $2, 'IN_PROGRESS', 'fp2')`,
        [order.id, `${order.order_number}-dup`],
      ),
      /order_shipments_order_id_key|duplicate key/i,
    );
    assert.equal(await shipmentRows(order.id), 1);
  });

  test("quote → order row keeps carrier, service, delivery method and server-computed amounts", async () => {
    const input = {
      items: [{ slug: fx.priced.slug, quantity: 2 }],
      address: {
        recipient_name: "Test Buyer",
        mobile: "9000000001",
        address_line_1: "1 Test Street",
        city: "Kamareddy",
        state: "Telangana",
        postal_code: "503111",
      },
      delivery_service: "RAPIDO_LOCAL",
      // A tampered client-side amount must have no effect.
      shipping_amount: "1.00",
    };
    for (const userId of [fx.userId, null]) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const quote = await orderService.buildQuote(userId, input, client, {
          requireDeliveryService: true,
        });
        assert.equal(quote.shippingService, "RAPIDO_LOCAL");
        assert.equal(quote.shippingCarrier, "RAPIDO");
        assert.equal(quote.deliveryMethod, "LOCAL_MANUAL");
        assert.equal(quote.shipping, "80.00");
        assert.equal(quote.total, "1080.00");
        assert.equal(quote.shipmentWeightGrams, 500);
        const order = await orderRepository.createOrder({
          userId,
          guestName: userId ? null : "Guest Buyer",
          guestMobile: userId ? null : "9000000002",
          isGuestOrder: !userId,
          address: quote.address,
          subtotal: quote.subtotal,
          discount: quote.discount,
          shipping: quote.shipping,
          tax: quote.tax,
          total: quote.total,
          couponId: null,
          checkoutFingerprint: randomUUID(),
          reservationExpiresAt: new Date(Date.now() + 20 * 60_000),
          shippingService: quote.shippingService,
          shippingCarrier: quote.shippingCarrier,
          shippingServiceName: quote.shippingServiceName,
          packageWeightGrams: quote.shipmentWeightGrams,
          deliveryMethod: quote.deliveryMethod,
        }, client);
        const row = (
          await client.query(
            `SELECT shipping_service, shipping_carrier, shipping_service_name,
                    delivery_method, shipping_amount, total_amount,
                    package_weight_grams, payment_status
             FROM orders WHERE id = $1`,
            [order.id],
          )
        ).rows[0];
        assert.equal(row.shipping_service, "RAPIDO_LOCAL");
        assert.equal(row.shipping_carrier, "RAPIDO");
        assert.equal(row.shipping_service_name, "Local Kamareddy Delivery");
        assert.equal(row.delivery_method, "LOCAL_MANUAL");
        assert.equal(Number(row.shipping_amount), 80);
        assert.equal(Number(row.total_amount), 1080);
        assert.equal(Number(row.package_weight_grams), 500);
        assert.equal(row.payment_status, "PENDING");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    }
  });

  test("backend rejects unavailable, unverified or manipulated delivery selections", async () => {
    const base = (overrides = {}) => ({
      items: [{ slug: fx.priced.slug, quantity: 1 }],
      address: {
        recipient_name: "Test Buyer",
        mobile: "9000000001",
        address_line_1: "1 Test Street",
        city: "Kamareddy",
        state: "Telangana",
        postal_code: "503111",
      },
      ...overrides,
    });
    const quote = (input, options = { requireDeliveryService: true }) =>
      orderService.buildQuote(fx.userId, input, pool, options);

    // Delhivery and DTDC are never selectable without verified rates/serviceability.
    for (const service of ["DELHIVERY_SURFACE", "DTDC_STANDARD"]) {
      await assert.rejects(
        quote(base({ delivery_service: service })),
        (error) => error.statusCode === 409,
      );
    }
    // Unknown service codes are rejected outright.
    await assert.rejects(
      quote(base({ delivery_service: "FEDEX_AIR" })),
      (error) => error.statusCode === 400,
    );
    // Pincode outside Rapido's configured area: option disappears.
    const outside = base({ delivery_service: "RAPIDO_LOCAL" });
    outside.address.postal_code = "500001";
    await assert.rejects(quote(outside), (error) => error.statusCode === 409);
    const outsideQuote = await quote(outside, { requireDeliveryService: false });
    const outsideRapido = outsideQuote.deliveryOptions.find(
      (option) => option.service === "RAPIDO_LOCAL",
    );
    assert.equal(outsideRapido.available, false);
    assert.equal(outsideQuote.selectedDeliveryService, null);
    // Missing Rapido price on any item makes Rapido unavailable.
    await assert.rejects(
      quote(base({
        items: [{ slug: fx.unpriced.slug, quantity: 1 }],
        delivery_service: "RAPIDO_LOCAL",
      })),
      (error) => error.statusCode === 409,
    );
    // Changing the pincode changes which options are offered.
    const inside = await quote(base(), { requireDeliveryService: false });
    assert.equal(
      inside.deliveryOptions.find((option) => option.service === "RAPIDO_LOCAL").available,
      true,
    );
    assert.deepEqual(
      inside.deliveryOptions
        .filter((option) => option.available)
        .map((option) => option.service),
      ["RAPIDO_LOCAL"],
    );
  });

  test("inventory reservation holds stock for a pending order and is released on expiry; no shipment is booked", async () => {
    const availableStock = async (client) =>
      (await orderRepository.getProductForCheckout(fx.priced.slug, null, client)).available_stock;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const before = await availableStock(client);
      const quote = await orderService.buildQuote(
        fx.userId,
        {
          items: [{ slug: fx.priced.slug, quantity: 3 }],
          address: {
            recipient_name: "Test Buyer",
            mobile: "9000000001",
            address_line_1: "1 Test Street",
            city: "Kamareddy",
            state: "Telangana",
            postal_code: "503111",
          },
          delivery_service: "RAPIDO_LOCAL",
        },
        client,
        { requireDeliveryService: true },
      );
      const order = await orderRepository.createOrder({
        userId: fx.userId,
        address: quote.address,
        subtotal: quote.subtotal,
        discount: quote.discount,
        shipping: quote.shipping,
        tax: quote.tax,
        total: quote.total,
        couponId: null,
        checkoutFingerprint: randomUUID(),
        reservationExpiresAt: new Date(Date.now() + 20 * 60_000),
        shippingService: quote.shippingService,
        shippingCarrier: quote.shippingCarrier,
        shippingServiceName: quote.shippingServiceName,
        packageWeightGrams: quote.shipmentWeightGrams,
        deliveryMethod: quote.deliveryMethod,
      }, client);
      const items = await orderRepository.createOrderItems(order.id, quote.items, client);
      await orderRepository.reserveInventory(
        order.id,
        items,
        new Date(Date.now() + 20 * 60_000),
        client,
      );
      assert.equal(await availableStock(client), before - 3);
      // Payment never completes: the reservation expires and stock returns.
      await orderRepository.expirePendingOrder(order.id, client);
      assert.equal(await availableStock(client), before);
      const { rows } = await client.query(
        "SELECT payment_status FROM orders WHERE id = $1",
        [order.id],
      );
      assert.notEqual(rows[0].payment_status, "PAID");
      const shipments = await client.query(
        "SELECT 1 FROM order_shipments WHERE order_id = $1",
        [order.id],
      );
      assert.equal(shipments.rowCount, 0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("Delhivery booking reservation: one attempt, UNKNOWN blocks retries, FAILED can be retried on the same row", async () => {
    const order = await delhivery();
    const first = await orderTrackingRepository.reserveShipmentCreation(order.id, "fp-1");
    const stored = await one(
      "SELECT provider, carrier_service, creation_status FROM order_shipments WHERE id = $1",
      [first.id],
    );
    assert.deepEqual(
      { ...stored },
      { provider: "DELHIVERY", carrier_service: "DELHIVERY_SURFACE", creation_status: "IN_PROGRESS" },
    );
    await assert.rejects(
      orderTrackingRepository.reserveShipmentCreation(order.id, "fp-2"),
      (error) => error.statusCode === 409,
    );
    await orderTrackingRepository.markShipmentOutcomeUnknown(first.id, "request timed out");
    await assert.rejects(
      orderTrackingRepository.reserveShipmentCreation(order.id, "fp-3"),
      (error) => error.statusCode === 409 && /unknown outcome/i.test(error.message),
    );
    await pool.query(
      "UPDATE order_shipments SET creation_status = 'FAILED' WHERE id = $1",
      [first.id],
    );
    const retry = await orderTrackingRepository.reserveShipmentCreation(order.id, "fp-4");
    assert.equal(retry.id, first.id, "the failed attempt row is retained and reused");
    assert.equal(await shipmentRows(order.id), 1);
  });

  test("concurrent booking requests create exactly one shipment attempt", async () => {
    const order = await delhivery();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        orderTrackingRepository.reserveShipmentCreation(order.id, `fp-${index}`),
      ),
    );
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.ok(
      results
        .filter((result) => result.status === "rejected")
        .every((result) => result.reason.statusCode === 409),
    );
    assert.equal(await shipmentRows(order.id), 1);
  });

  test("Delhivery cannot reserve or operate on Rapido or DTDC orders; legacy orders fall back to Delhivery", async () => {
    for (const make of [rapido, () => dtdc("DTDC_STANDARD"), () => dtdc("DTDC_SURFACE"), () => dtdc("DTDC_AIR")]) {
      const order = await make();
      const client = forbiddenCarrierClient();
      await assert.rejects(
        orderTrackingRepository.reserveShipmentCreation(order.id, "fp"),
        (error) => error.statusCode === 409,
      );
      await assert.rejects(
        delhiveryService.createOrderShipment(order.id, client),
        (error) => error.statusCode === 409,
      );
      await assert.rejects(
        delhiveryService.checkOrderServiceability(order.id, client),
        (error) => error.statusCode === 409,
      );
      assert.deepEqual(client.calls, []);
      assert.equal(await shipmentRows(order.id), 0);
      assert.equal(await operationRows(order.id), 0);
    }

    // A foreign shipment row also blocks a Delhivery reservation.
    const withDtdcRow = await delhivery();
    await pool.query(
      `INSERT INTO order_shipments (order_id, external_order_reference, creation_status, request_fingerprint, provider, carrier_service, service_name)
       VALUES ($1,$2,'FAILED','fp','DTDC','DTDC_STANDARD','DTDC Standard')`,
      [withDtdcRow.id, withDtdcRow.order_number],
    );
    await assert.rejects(
      orderTrackingRepository.reserveShipmentCreation(withDtdcRow.id, "fp"),
      (error) => error.statusCode === 409,
    );

    // Legacy order (no stored carrier) still uses Delhivery.
    const old = await legacy();
    const stored = await one("SELECT shipping_carrier FROM orders WHERE id = $1", [old.id]);
    assert.equal(stored.shipping_carrier, null);
    const originalLocation = env.delhiveryPickupLocation;
    env.delhiveryPickupLocation = "TEST PICKUP";
    try {
      const client = forbiddenCarrierClient();
      await assert.rejects(
        delhiveryService.checkOrderServiceability(old.id, client),
        /carrier API must not be called: checkPincode/,
      );
      assert.deepEqual(client.calls, ["checkPincode"]);
    } finally {
      env.delhiveryPickupLocation = originalLocation;
    }
    const reserved = await orderTrackingRepository.reserveShipmentCreation(old.id, "fp");
    assert.ok(reserved.id);
    const legacyShipment = await one(
      "SELECT provider FROM order_shipments WHERE id = $1",
      [reserved.id],
    );
    assert.equal(legacyShipment.provider, "DELHIVERY");
    assert.equal(
      (await one("SELECT shipping_carrier FROM orders WHERE id = $1", [old.id])).shipping_carrier,
      null,
      "the legacy order's stored carrier is not rewritten",
    );
  });

  test("DTDC serviceability is refused for Rapido and Delhivery orders without network or diagnostics", async () => {
    const originalUrl = env.dtdcPincodeApiBaseUrl;
    env.dtdcPincodeApiBaseUrl = "https://dtdc.invalid";
    try {
      for (const make of [rapido, delhivery, legacy]) {
        const order = await make();
        await assert.rejects(
          dtdcShipmentService.checkPincode(order.id),
          (error) => error.statusCode === 409,
        );
        assert.equal(await operationRows(order.id), 0);
      }
    } finally {
      env.dtdcPincodeApiBaseUrl = originalUrl;
    }
  });

  test("carrier tracking events and unknown-outcome resolution only affect shipments of the same provider", async () => {
    const dtdcOrder = await dtdc();
    const awb = `DTDC${sfx}`.toUpperCase();
    await pool.query(
      `INSERT INTO order_shipments (order_id, external_order_reference, creation_status, request_fingerprint, provider, carrier_service, service_name, awb)
       VALUES ($1,$2,'UNKNOWN','fp','DTDC','DTDC_STANDARD','DTDC Standard',$3)`,
      [dtdcOrder.id, dtdcOrder.order_number, awb],
    );
    const event = (eventAwb, fingerprint) => ({
      awb: eventAwb,
      externalEventId: fingerprint,
      fingerprint,
      statusType: "UD",
      status: "In Transit",
      eventCode: "X-UCI",
      normalizedStatus: "SHIPPED",
      location: "Hyderabad",
      eventTimestamp: new Date(),
      isException: false,
      customerMessage: "In transit",
      rawPayload: {},
    });
    assert.deepEqual(
      await orderTrackingRepository.applyTrackingEvent(event(awb, `fp-${sfx}-1`)),
      { matched: false },
    );
    assert.equal(
      (await one("SELECT shipping_status FROM orders WHERE id = $1", [dtdcOrder.id])).shipping_status,
      "CONFIRMED",
    );
    await assert.rejects(
      orderTrackingRepository.resolveUnknownShipment(dtdcOrder.id, fx.adminId, {
        awb: null,
        reason: "confirmed not created",
      }),
      (error) => error.statusCode === 404,
    );
    assert.equal(
      (await one("SELECT creation_status FROM order_shipments WHERE order_id = $1", [dtdcOrder.id]))
        .creation_status,
      "UNKNOWN",
    );

    const delhiveryOrder = await delhivery();
    const reserved = await orderTrackingRepository.reserveShipmentCreation(delhiveryOrder.id, "fp");
    const delhiveryAwb = `DLV${sfx}`.toUpperCase();
    await orderTrackingRepository.finishShipmentCreation(reserved.id, {
      awb: delhiveryAwb,
      shipmentReference: null,
      trackingUrl: null,
    });
    const applied = await orderTrackingRepository.applyTrackingEvent(
      event(delhiveryAwb, `fp-${sfx}-2`),
    );
    assert.equal(applied.matched, true);
    assert.equal(applied.status, "SHIPPED");
    const history = await pool.query(
      "SELECT status, source FROM order_status_history WHERE order_id = $1 AND source = 'DELHIVERY'",
      [delhiveryOrder.id],
    );
    assert.deepEqual(history.rows, [{ status: "SHIPPED", source: "DELHIVERY" }]);
  });

  test("Rapido manual progress is forward-only, idempotent, audited and creates no carrier data", async () => {
    const order = await rapido();
    // Cannot skip the processing step.
    await assert.rejects(
      orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "SHIPPED", "too early"),
      (error) => error.statusCode === 409,
    );
    await orderRepository.markOrderProcessing(order.id, fx.adminId, "start preparing");
    await orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "SHIPPED", "handed to rider");
    // Duplicate and concurrent identical updates add one history row.
    await Promise.all([
      orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "OUT_FOR_DELIVERY", "rider on the way"),
      orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "OUT_FOR_DELIVERY", "rider on the way"),
    ]);
    await assert.rejects(
      orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "SHIPPED", "going backwards"),
      (error) => error.statusCode === 409,
    );
    await orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "DELIVERED", "customer received");
    await assert.rejects(
      orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "OUT_FOR_DELIVERY", "going backwards"),
      (error) => error.statusCode === 409,
    );

    assert.equal(
      (await one("SELECT shipping_status FROM orders WHERE id = $1", [order.id])).shipping_status,
      "DELIVERED",
    );
    const history = (
      await pool.query(
        `SELECT status, source, actor_id, reason FROM order_status_history
         WHERE order_id = $1 AND source = 'ADMIN' ORDER BY event_timestamp, created_at`,
        [order.id],
      )
    ).rows;
    assert.deepEqual(history.map((row) => row.status), [
      "PROCESSING",
      "SHIPPED",
      "OUT_FOR_DELIVERY",
      "DELIVERED",
    ]);
    assert.ok(history.every((row) => row.actor_id === fx.adminId && row.reason));

    // No fabricated carrier artefacts.
    assert.equal(await shipmentRows(order.id), 0);
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM shipment_tracking_events WHERE order_id = $1", [order.id]),
      0,
    );
    assert.equal(await operationRows(order.id), 0);

    // Customer-facing and admin timeline expose the manual updates only.
    for (const admin of [false, true]) {
      const details = await orderTrackingRepository.getTrackingDetails(order.id, { admin });
      assert.equal(details.shipment, null);
      assert.deepEqual(details.tracking_events, []);
      const timeline = details.timeline.map((entry) => `${entry.source}:${entry.status}`);
      assert.deepEqual(timeline, [
        "SYSTEM:ORDER_PLACED",
        "ADMIN:PROCESSING",
        "ADMIN:SHIPPED",
        "ADMIN:OUT_FOR_DELIVERY",
        "ADMIN:DELIVERED",
      ].filter((entry) => timeline.includes(entry)));
      assert.ok(timeline.includes("ADMIN:DELIVERED"));
      for (const entry of details.timeline) {
        // Internal admin reasons and actor IDs are visible to admins only.
        assert.equal("reason" in entry, admin);
        assert.equal("actor_id" in entry, admin);
      }
    }
  });

  test("Rapido failed delivery is an audited exception, idempotent, and never a milestone", async () => {
    const order = await rapido();
    await orderRepository.markOrderProcessing(order.id, fx.adminId, "start preparing");
    // Not yet out for delivery: a failed attempt cannot be recorded.
    await assert.rejects(
      orderRepository.recordRapidoDeliveryFailed(order.id, fx.adminId, "customer unreachable"),
      (error) => error.statusCode === 409,
    );
    await orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "SHIPPED", "handed to rider");
    await orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "OUT_FOR_DELIVERY", "rider on the way");
    await Promise.all([
      orderRepository.recordRapidoDeliveryFailed(order.id, fx.adminId, "customer unreachable"),
      orderRepository.recordRapidoDeliveryFailed(order.id, fx.adminId, "customer unreachable"),
    ]);
    await orderRepository.recordRapidoDeliveryFailed(order.id, fx.adminId, "customer unreachable");
    const failures = (
      await pool.query(
        `SELECT status, actor_id, reason FROM order_status_history
         WHERE order_id = $1 AND metadata->>'event_type' = 'DELIVERY_FAILED'`,
        [order.id],
      )
    ).rows;
    assert.equal(failures.length, 1);
    assert.equal(failures[0].status, "OUT_FOR_DELIVERY");
    assert.equal(failures[0].actor_id, fx.adminId);
    // The order is still Out for Delivery, never Delivered or Cancelled.
    assert.equal(
      (await one("SELECT shipping_status FROM orders WHERE id = $1", [order.id])).shipping_status,
      "OUT_FOR_DELIVERY",
    );
    const details = await orderTrackingRepository.getTrackingDetails(order.id);
    assert.ok(details.timeline.some((entry) => entry.event_type === "DELIVERY_FAILED"));
    assert.ok(details.timeline.every((entry) => !("reason" in entry)));
    // A later successful delivery is still possible, and a Delhivery order refuses it.
    await orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "DELIVERED", "customer received");
    await assert.rejects(
      orderRepository.recordRapidoDeliveryFailed(order.id, fx.adminId, "after delivery"),
      (error) => error.statusCode === 409,
    );
  });

  test("a customer can read tracking only for their own order; carrier tokens never appear", async () => {
    const customerService = require("../../src/services/customerService");
    const order = await rapido();
    await orderRepository.markOrderProcessing(order.id, fx.adminId, "start preparing");
    const own = await customerService.getOwnOrder(fx.userId, order.id);
    assert.equal(own.id, order.id);
    assert.ok(Array.isArray(own.timeline));
    assert.equal(own.shipment, null);
    // Another customer, and an unknown id, see nothing.
    const otherId = (
      await one(
        "INSERT INTO users (name, email, mobile) VALUES ('Other', $1, $2) RETURNING id",
        [`other-${sfx}@example.test`, `8${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`],
      )
    ).id;
    await assert.rejects(customerService.getOwnOrder(otherId, order.id), (error) => error.statusCode === 404);
    await assert.rejects(
      customerService.getOwnOrder(fx.userId, "00000000-0000-4000-8000-000000000000"),
      (error) => error.statusCode === 404,
    );
    // Customer-facing tracking carries no internal reasons, actors or provider secrets.
    const serialized = JSON.stringify(own);
    for (const key of ["actor_id", "access_token", "x-access-token", "password"]) {
      assert.ok(!serialized.includes(key), key);
    }
    for (const entry of own.timeline) assert.equal("reason" in entry, false);
  });

  test("manual delivery progress is refused for non-Rapido, unpaid and cancelled orders", async () => {
    // Non-Rapido orders are already PROCESSING and paid, so only the carrier
    // rule can be what refuses them.
    const processing = { shippingStatus: "PROCESSING" };
    const refused = [
      await makeOrder({ carrier: "DTDC", service: "DTDC_SURFACE", deliveryMethod: "CARRIER", ...processing }),
      await makeOrder({ carrier: "DTDC", service: "DTDC_AIR", deliveryMethod: "CARRIER", ...processing }),
      await makeOrder({ carrier: "DELHIVERY", service: "DELHIVERY_SURFACE", deliveryMethod: "CARRIER", ...processing }),
      await makeOrder({ carrier: null, service: "STANDARD", deliveryMethod: null, ...processing }),
      await makeOrder({
        carrier: "RAPIDO", service: "RAPIDO_LOCAL", deliveryMethod: "LOCAL_MANUAL",
        paymentStatus: "PENDING", shippingStatus: "PROCESSING",
      }),
      await makeOrder({
        carrier: "RAPIDO", service: "RAPIDO_LOCAL", deliveryMethod: "LOCAL_MANUAL",
        shippingStatus: "CANCELLED",
      }),
    ];
    for (const order of refused) {
      await assert.rejects(
        orderRepository.markRapidoLocalStatus(order.id, fx.adminId, "DELIVERED", "manual update"),
        (error) => error.statusCode === 409,
      );
      assert.equal(
        await count(
          "SELECT COUNT(*) AS n FROM order_status_history WHERE order_id = $1 AND source = 'ADMIN'",
          [order.id],
        ),
        0,
      );
    }
  });

  test("diagnostics: records, filters, inspects and redacts for both carriers", async () => {
    const delhiveryOrder = await delhivery();
    const dtdcOrder = await dtdc();
    const secret = `SECRET-${sfx}`;
    const record = (repository, order, overrides) =>
      repository.createOperation({
        operationName: "SERVICEABILITY",
        requestId: randomUUID(),
        orderId: order.id,
        orderNumber: order.order_number,
        httpMethod: "GET",
        endpointPath: "/test",
        environment: "staging",
        requestPayload: { token: secret, pincode: "503111" },
        responsePayload: { error: `Token ${secret} rejected` },
        sensitiveValues: [secret],
        httpStatus: 401,
        success: false,
        errorCode: "HTTP_401",
        errorMessage: `Authorization Token ${secret} rejected`,
        durationMs: 12,
        ...overrides,
      });
    const delhiveryOp = await record(delhiveryDiagnostics, delhiveryOrder, {});
    await record(delhiveryDiagnostics, delhiveryOrder, {
      operationName: "MANIFEST", success: true, httpStatus: 200, errorCode: null, errorMessage: null,
    });
    const dtdcOp = await record(dtdcDiagnostics, dtdcOrder, { operationName: "PINCODE_SERVICEABILITY" });

    for (const [repository, order, operation, unrelated] of [
      [delhiveryDiagnostics, delhiveryOrder, delhiveryOp, dtdcOrder],
      [dtdcDiagnostics, dtdcOrder, dtdcOp, delhiveryOrder],
    ]) {
      const byOrder = await repository.listOperations({ orderNumber: order.order_number });
      assert.ok(byOrder.operations.length >= 1);
      assert.ok(byOrder.operations.every((row) => row.order_number === order.order_number));
      const none = await repository.listOperations({ orderNumber: unrelated.order_number });
      assert.equal(none.operations.length, 0, "a carrier's diagnostics never list the other carrier's order");
      const failed = await repository.listOperations({ orderNumber: order.order_number, success: false });
      assert.ok(failed.operations.every((row) => row.success === false));
      const inspected = await repository.getOperationById(operation.id);
      assert.equal(inspected.http_status, 401);
      assert.equal(inspected.environment, "staging");
      assert.ok(!JSON.stringify(inspected).includes(secret), "credentials are redacted");
    }
    const byOperation = await delhiveryDiagnostics.listOperations({
      orderNumber: delhiveryOrder.order_number,
      operation: "MANIFEST",
    });
    assert.equal(byOperation.operations.length, 1);
    assert.equal(byOperation.operations[0].success, true);
  });

  // ---- Manual reconciliation of an UNKNOWN Delhivery shipment ---------------

  const REASON = "Checked in the Delhivery panel";

  async function unknownShipment() {
    const order = await delhivery();
    const attempt = await orderTrackingRepository.reserveShipmentCreation(order.id, "fp");
    await orderTrackingRepository.markShipmentOutcomeUnknown(attempt.id, "request timed out");
    return { order, shipmentId: attempt.id };
  }
  const reconcile = (orderId, outcome) =>
    delhiveryService.resolveUnknownOrderShipment(orderId, fx.adminId, { reason: REASON, ...outcome });
  const shipmentOf = (orderId) =>
    one("SELECT * FROM order_shipments WHERE order_id = $1", [orderId]);
  const historyOf = async (orderId) =>
    (await pool.query(
      `SELECT status, source, actor_id, reason, description
       FROM order_status_history WHERE order_id = $1`,
      [orderId],
    )).rows;
  const orderOf = (orderId) => one("SELECT * FROM orders WHERE id = $1", [orderId]);
  const historyEntry = (description) => ({
    status: "CONFIRMED", source: "ADMIN", actor_id: fx.adminId, reason: REASON, description,
  });

  test("reconciliation with a matching waybill marks the shipment CREATED and records history", async () => {
    const { order, shipmentId } = await unknownShipment();
    const before = await orderOf(order.id);
    const awb = `AWB${randomBytes(6).toString("hex")}`;

    const result = await reconcile(order.id, { awb });

    assert.equal(result.creation_status, "CREATED");
    const row = await shipmentOf(order.id);
    assert.deepEqual(
      [row.id, row.creation_status, row.awb, row.last_error],
      [shipmentId, "CREATED", awb, null],
    );
    assert.ok(row.shipment_created_at);
    assert.deepEqual(await historyOf(order.id), [
      historyEntry("Unresolved Delhivery request matched to an existing waybill."),
    ]);
    assert.deepEqual(await orderOf(order.id), before, "the order itself is not changed");
  });

  test("reconciliation as not created marks the shipment FAILED and retryable on the same row", async () => {
    const { order, shipmentId } = await unknownShipment();

    const result = await reconcile(order.id, { confirmedNotCreated: true });

    assert.equal(result.creation_status, "FAILED");
    const row = await shipmentOf(order.id);
    assert.deepEqual(
      [row.creation_status, row.awb, row.shipment_created_at, row.last_error],
      ["FAILED", null, null, REASON],
    );
    assert.deepEqual(await historyOf(order.id), [
      historyEntry("Unresolved Delhivery request confirmed not created by the carrier."),
    ]);
    const retry = await orderTrackingRepository.reserveShipmentCreation(order.id, "fp-retry");
    assert.equal(retry.id, shipmentId);
    assert.equal(await shipmentRows(order.id), 1);
  });

  test("a failure at commit rolls back the shipment and the history together", async (t) => {
    for (const outcome of [{ awb: `AWB${randomBytes(6).toString("hex")}` }, { confirmedNotCreated: true }]) {
      const { order } = await unknownShipment();
      const before = await shipmentOf(order.id);
      let writes = null;
      const connect = pool.connect.bind(pool);
      const mock = t.mock.method(pool, "connect", (callback) => {
        // pool.query() connects with a callback; leave those connections alone.
        if (callback) return connect(callback);
        return connect().then((client) => ({
          async query(sql, values) {
            if (sql === "COMMIT") {
              // Both writes are visible inside the transaction before it fails.
              const inside = await client.query(
                `SELECT s.creation_status,
                        (SELECT COUNT(*) FROM order_status_history h WHERE h.order_id = s.order_id) AS history
                 FROM order_shipments s WHERE s.order_id = $1`,
                [order.id],
              );
              writes = inside.rows[0];
              throw new Error("injected commit failure");
            }
            return client.query(sql, values);
          },
          release: () => client.release(),
        }));
      });
      await assert.rejects(reconcile(order.id, outcome), /injected commit failure/);
      mock.mock.restore();

      assert.deepEqual(
        { ...writes },
        { creation_status: outcome.awb ? "CREATED" : "FAILED", history: "1" },
      );
      assert.deepEqual(await shipmentOf(order.id), before);
      assert.equal(before.creation_status, "UNKNOWN");
      assert.deepEqual(await historyOf(order.id), []);
    }
  });

  test("reconciliation validation still rejects bad requests and changes nothing", async () => {
    const { order } = await unknownShipment();
    const before = await shipmentOf(order.id);
    for (const outcome of [
      {},
      { confirmedNotCreated: "true" },
      { awb: "AWB12345", confirmedNotCreated: true },
      { awb: "no spaces allowed" },
      { awb: "AWB12345", reason: "no" },
    ]) {
      await assert.rejects(reconcile(order.id, outcome), (error) => error.statusCode === 400);
    }
    assert.deepEqual(await shipmentOf(order.id), before);
    assert.deepEqual(await historyOf(order.id), []);

    const booking = await delhivery();
    await orderTrackingRepository.reserveShipmentCreation(booking.id, "fp");
    await assert.rejects(
      reconcile(booking.id, { confirmedNotCreated: true }),
      (error) => error.statusCode === 409 && /ten minutes/.test(error.message),
    );
    const missing = await delhivery();
    await assert.rejects(
      reconcile(missing.id, { confirmedNotCreated: true }),
      (error) => error.statusCode === 404,
    );
  });

  test("reconciliation leaves other records alone and cannot be applied twice", async () => {
    const bystander = await unknownShipment();
    const bystanderBefore = [await shipmentOf(bystander.order.id), await orderOf(bystander.order.id)];
    const { order } = await unknownShipment();

    const results = await Promise.allSettled([
      reconcile(order.id, { awb: `AWB${randomBytes(6).toString("hex")}` }),
      reconcile(order.id, { confirmedNotCreated: true }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(results.find((r) => r.status === "rejected").reason.statusCode, 409);
    const settled = await shipmentOf(order.id);
    await assert.rejects(
      reconcile(order.id, { confirmedNotCreated: true }),
      (error) => error.statusCode === 409,
    );
    assert.deepEqual(await shipmentOf(order.id), settled);
    assert.equal((await historyOf(order.id)).length, 1);

    assert.deepEqual(
      [await shipmentOf(bystander.order.id), await orderOf(bystander.order.id)],
      bystanderBefore,
    );
    assert.deepEqual(await historyOf(bystander.order.id), []);
  });

  test("the reconciliation route still requires an active administrator", async (t) => {
    const app = require("../../src/app");
    const jwt = require("jsonwebtoken");
    const { order } = await unknownShipment();
    const server = app.listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/api/admin/orders/${order.id}/shipping/resolve-unknown`;
    const send = (claims) =>
      originalFetch(url, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...(claims ? { Authorization: `Bearer ${jwt.sign(claims, env.jwtSecret)}` } : {}),
        },
        body: JSON.stringify({ confirmed_not_created: true, reason: REASON }),
      });

    assert.equal((await send(null)).status, 401);
    assert.equal((await send({ type: "customer", sub: fx.userId })).status, 403);
    assert.equal((await send({ type: "admin", role: "admin", sub: randomUUID() })).status, 403);
    assert.equal((await shipmentOf(order.id)).creation_status, "UNKNOWN");
    assert.equal((await send({ type: "admin", role: "admin", sub: fx.adminId })).status, 200);
    assert.equal((await shipmentOf(order.id)).creation_status, "FAILED");
  });
}
