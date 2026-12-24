// Database-backed tests for the email notification system. Scratch/test DB only.
// The email transport is an in-memory capture; no real email, courier or
// Razorpay call can happen.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, createHmac } = require("node:crypto");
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
  if (!/test|staging/i.test(target.pathname.slice(1))) return "database name must contain 'test' or 'staging'";
  let configured = process.env.DATABASE_URL;
  try {
    configured =
      configured ||
      require("dotenv").parse(fs.readFileSync(path.resolve(__dirname, "../../.env"))).DATABASE_URL;
  } catch {}
  if (configured) {
    try {
      const other = new URL(configured);
      if (other.hostname === target.hostname && other.port === target.port && other.pathname === target.pathname) {
        return "refusing to run against the application's configured DATABASE_URL";
      }
    } catch {}
  }
  return null;
}

const problem = safetyProblem();
if (problem) {
  test("email notification database tests", { skip: problem }, () => {});
} else {
  register();
}

function register() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) process.env.DATABASE_SSL = "false";
  process.env.JWT_SECRET = process.env.JWT_SECRET || "x".repeat(40);
  process.env.ADMIN_NOTIFICATION_EMAIL = "ops@example.test";

  const pool = require("../../src/config/database");
  const svc = require("../../src/services/returnService");
  const notif = require("../../src/services/notificationService");
  const transport = require("../../src/services/emailTransport");
  const templates = require("../../src/services/emailTemplates");
  const { env } = require("../../src/config/env");
  const orders = require("../../src/repositories/orderRepository");
  const tracking = require("../../src/repositories/orderTrackingRepository");

  notif.setAutoProcessForTests(false); // tests drain their own orders explicitly

  const sfx = randomBytes(4).toString("hex");
  const mobile = `9${String(parseInt(sfx, 16)).padStart(9, "0").slice(-9)}`;
  const email = `mail-${sfx}@example.test`;
  const fx = {};
  const admin = {};
  const one = async (sql, v = []) => (await pool.query(sql, v)).rows[0];
  let seq = 0;

  async function makeOrder({ shipping = "CONFIRMED", payment = "PAID", userId = fx.userId, carrier = null, exchangeRequestId = null } = {}) {
    const order = await one(
      `INSERT INTO orders (user_id, guest_name, guest_mobile, is_guest_order, subtotal, total_amount, payment_status, shipping_status, shipping_address,
         shipping_carrier, exchange_request_id, delivery_method)
       VALUES ($1,$7,$8,$9,500,500,$2,$3,'{"recipient_name":"T"}',$4,$5,$6) RETURNING id, order_number`,
      [userId, payment, shipping, carrier, exchangeRequestId, carrier === "RAPIDO" ? "LOCAL_MANUAL" : null, userId ? null : "Guest", userId ? null : "9123456789", !userId],
    );
    mine.push(order.id);
    const item = await one(
      `INSERT INTO order_items (order_id, product_id, variant_id, product_name, variant_name, sku, unit_price, quantity, line_total)
       VALUES ($1,$2,$3,'Item','A','SKU',500,1,500) RETURNING id`,
      [order.id, fx.productId, fx.varA],
    );
    const pay = await one(
      `INSERT INTO payments (order_id, razorpay_order_id, razorpay_payment_id, amount, status, method, gateway_amount_paise, gateway_currency)
       VALUES ($1,$2,$3,500,'CAPTURED','card',50000,'INR') RETURNING id`,
      [order.id, `order_${randomBytes(6).toString("hex")}`, `pay_${randomBytes(6).toString("hex")}`],
    );
    return { ...order, itemId: item.id, paymentId: pay.id };
  }
  const history = (order, status, source, extra = {}) =>
    orders.insertOrderStatusHistory({
      orderId: order.id, status, source, description: status, sourceKey: `${source}:${++seq}:${randomBytes(3).toString("hex")}`, ...extra,
    });
  const setStatus = (order, status) => pool.query("UPDATE orders SET shipping_status=$2 WHERE id=$1", [order.id, status]);
  const rows = (order, where = "") =>
    pool.query(`SELECT template_key, status, skip_reason, recipient_type FROM email_notifications WHERE order_id=$1 ${where} ORDER BY created_at`, [order.id]).then((r) => r.rows);
  const keys = async (order) => (await rows(order)).map((r) => r.template_key);
  const mine = [];
  const drain = async () => { let n; do { n = (await notif.processDue({ limit: 100, orderIds: mine })).processed; } while (n); };

  async function shipment(order, provider, awb) {
    await pool.query(
      `INSERT INTO order_shipments (order_id, provider, carrier_service, service_name, external_order_reference, shipment_reference, awb, creation_status, request_fingerprint)
       VALUES ($1,$2,$4,$4,$3,$3,$3,'CREATED','fp')`,
      [order.id, provider, awb, provider === "DTDC" ? "DTDC_STANDARD" : "DELHIVERY_SURFACE"],
    );
  }
  async function delhiveryEvent(order, awb, over = {}) {
    seq += 1;
    return tracking.applyTrackingEvent({
      awb, fingerprint: randomBytes(32).toString("hex"), status: "In Transit", statusType: "UD",
      normalizedStatus: "SHIPPED", eventTimestamp: new Date(Date.now() + seq * 1000), isException: false, rawPayload: {}, ...over,
    });
  }

  test.before(async () => {
    admin.id = (await one("INSERT INTO admins (name, email, password_hash) VALUES ('A',$1,'x') RETURNING id", [`adm-${sfx}@example.test`])).id;
    fx.userId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Asha Buyer',$1,$2) RETURNING id", [email, mobile])).id;
    const cat = await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`C ${sfx}`, `c-${sfx}`]);
    fx.productId = (await one("INSERT INTO products (name, slug, sku, category_id, price, stock, active) VALUES ($1,$2,$3,$4,500,10,TRUE) RETURNING id", [`P ${sfx}`, `p-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), cat.id])).id;
    fx.varA = (await one("INSERT INTO product_variants (product_id, variant_name, price, stock) VALUES ($1,'A',500,5) RETURNING id", [fx.productId])).id;
    await pool.query("DELETE FROM email_templates");
    await pool.query("DELETE FROM email_notifications");
  });
  test.beforeEach(() => {
    transport.captured.length = 0;
    transport.useCaptureForTests();
  });
  test.after(async () => {
    transport.setTransportForTests(null);
    await pool.end();
  });

  test("every template renders fixed text and HTML; dynamic values are escaped", () => {
    for (const key of Object.keys(templates.TEMPLATES)) {
      const out = templates.render(key, templates.SAMPLE_CONTEXT);
      assert.ok(out.subject && out.html.includes("<table") && out.text.length > 20, key);
      assert.equal(/\{\{|undefined|null/.test(out.html + out.text), false, key);
    }
    const xss = templates.render("ORDER_SHIPPED", { ...templates.SAMPLE_CONTEXT, customer_name: "<img src=x onerror=1>" });
    assert.equal(xss.html.includes("<img src=x"), false);
    assert.equal(/\+91|@/.test(templates.render("ORDER_PLACED", templates.SAMPLE_CONTEXT).html), true);
  });

  test("payment capture sends Order Confirmed + Payment Successful once, plus an admin alert; replays add nothing", async () => {
    const order = await makeOrder({ shipping: "PENDING", payment: "PENDING" });
    const payload = { sourceKey: `payment-confirmed:${order.paymentId}` };
    await pool.query("UPDATE orders SET shipping_status='CONFIRMED', payment_status='PAID' WHERE id=$1", [order.id]);
    await history(order, "CONFIRMED", "SYSTEM", payload);
    await history(order, "CONFIRMED", "SYSTEM", payload); // webhook replay (conflict)
    await notif.onOrderStatus(pool, { orderId: order.id, status: "CONFIRMED", source: "SYSTEM", sourceKey: payload.sourceKey, metadata: {} });
    assert.deepEqual((await keys(order)).sort(), ["ADMIN_ORDER_PAID", "ORDER_CONFIRMED", "PAYMENT_SUCCESSFUL"]);
    await drain();
    const mails = transport.captured.filter((m) => m.html.includes(order.order_number));
    assert.equal(mails.length, 3);
    const customer = mails.filter((m) => m.to === email);
    assert.equal(customer.length, 2);
    assert.ok(mails.some((m) => m.to === "ops@example.test"));
    assert.ok(customer.every((m) => m.html.includes(order.order_number) && m.html.includes("Asha Buyer")));
    await drain();
    assert.equal(transport.captured.filter((m) => m.html.includes(order.order_number)).length, 3);
    const logged = await rows(order);
    assert.ok(logged.every((r) => r.status === "ACCEPTED"));
  });

  test("failed payment emails once, never for an already-paid order", async () => {
    const failing = await makeOrder({ payment: "PENDING" });
    await pool.query("UPDATE payments SET status='PENDING' WHERE id=$1", [failing.paymentId]);
    await orders.markPaymentFailed(failing.paymentId, "card", "BAD_REQUEST", pool);
    await orders.markPaymentFailed(failing.paymentId, "card", "BAD_REQUEST", pool);
    assert.deepEqual(await keys(failing), ["PAYMENT_FAILED"]);
    const paid = await makeOrder({ payment: "PAID" });
    await pool.query("UPDATE payments SET status='PENDING' WHERE id=$1", [paid.paymentId]);
    await orders.markPaymentFailed(paid.paymentId, "card", "X", pool);
    assert.deepEqual(await keys(paid), []);
  });

  test("admin status updates: Processing/Shipped/Delivered/Cancelled map to the right template, no duplicates", async () => {
    const order = await makeOrder();
    for (const [status, tpl] of [["PROCESSING", "ORDER_PROCESSING"], ["SHIPPED", "ORDER_SHIPPED"], ["OUT_FOR_DELIVERY", "ORDER_OUT_FOR_DELIVERY"], ["DELIVERED", "ORDER_DELIVERED"]]) {
      await setStatus(order, status);
      await history(order, status, "ADMIN");
      await history(order, status, "ADMIN");
      assert.equal((await keys(order)).filter((k) => k === tpl).length, 1, tpl);
    }
    assert.deepEqual(await keys(order), ["ORDER_PROCESSING", "ORDER_SHIPPED", "ORDER_OUT_FOR_DELIVERY", "ORDER_DELIVERED"]);
    const cancelled = await makeOrder({ shipping: "PENDING", payment: "PENDING" });
    await setStatus(cancelled, "CANCELLED");
    await history(cancelled, "CANCELLED", "SYSTEM");
    assert.deepEqual(await keys(cancelled), ["ORDER_CANCELLED"]);
  });

  test("out-of-order and backfilled stages never email after the order moved on", async () => {
    const order = await makeOrder({ shipping: "DELIVERED" });
    await history(order, "SHIPPED", "DTDC");
    await history(order, "PROCESSING", "ADMIN");
    assert.deepEqual(await keys(order), []);
    const cancelled = await makeOrder({ shipping: "CANCELLED" });
    await history(cancelled, "SHIPPED", "DELHIVERY");
    assert.deepEqual(await keys(cancelled), []);
  });

  test("Delhivery: booking/minor scans send nothing; In Transit -> Shipped; Dispatched is not OFD; Delivered", async () => {
    const order = await makeOrder({ carrier: "DELHIVERY" });
    const awb = `H${sfx}${++seq}`;
    await shipment(order, "DELHIVERY", awb);
    await delhiveryEvent(order, awb, { status: "Manifested", normalizedStatus: null });
    assert.deepEqual(await keys(order), []);
    await delhiveryEvent(order, awb); // In Transit -> SHIPPED
    await delhiveryEvent(order, awb, { status: "Dispatched", statusType: "UD", normalizedStatus: "OUT_FOR_DELIVERY" });
    assert.deepEqual(await keys(order), ["ORDER_SHIPPED"]);
    await delhiveryEvent(order, awb, { status: "Delivered", statusType: "DL", normalizedStatus: "DELIVERED" });
    assert.deepEqual(await keys(order), ["ORDER_SHIPPED", "ORDER_DELIVERED"]);
    const fingerprint = randomBytes(32).toString("hex");
    const dup = { awb, fingerprint, status: "Delivered", statusType: "DL", normalizedStatus: "DELIVERED", eventTimestamp: new Date(), isException: false, rawPayload: {} };
    await tracking.applyTrackingEvent(dup);
    await tracking.applyTrackingEvent(dup);
    assert.equal((await keys(order)).filter((k) => k === "ORDER_DELIVERED").length, 1);
  });

  test("Delhivery exceptions: failed attempt, returning, returned; stale or finished orders stay silent", async () => {
    const order = await makeOrder({ shipping: "OUT_FOR_DELIVERY", carrier: "DELHIVERY" });
    const awb = `H${sfx}${++seq}`;
    await shipment(order, "DELHIVERY", awb);
    await delhiveryEvent(order, awb, { status: "Undelivered", statusType: "UD", normalizedStatus: null, isException: true, customerMessage: "Delivery attempted" });
    await delhiveryEvent(order, awb, { status: "In Transit", statusType: "RT", normalizedStatus: null, isException: true, customerMessage: "Returning to origin" });
    await delhiveryEvent(order, awb, { status: "RTO", statusType: "DL", normalizedStatus: null, isException: true, customerMessage: "Returned to origin" });
    assert.deepEqual(await keys(order), ["DELIVERY_FAILED", "RETURNING_TO_ORIGIN", "RETURNED_TO_ORIGIN"]);
    const done = await makeOrder({ shipping: "DELIVERED", carrier: "DELHIVERY" });
    const awb2 = `H${sfx}${++seq}`;
    await shipment(done, "DELHIVERY", awb2);
    await delhiveryEvent(done, awb2, { status: "Undelivered", statusType: "UD", normalizedStatus: null, isException: true, customerMessage: "Delivery attempted" });
    assert.deepEqual(await keys(done), []);
    const cancelled = await makeOrder({ shipping: "SHIPPED", carrier: "DELHIVERY" });
    const awb3 = `H${sfx}${++seq}`;
    await shipment(cancelled, "DELHIVERY", awb3);
    await delhiveryEvent(cancelled, awb3, { status: "Cancelled", statusType: "CN", normalizedStatus: null, isException: true, customerMessage: "Shipment cancelled" });
    assert.deepEqual(await keys(cancelled), []);
  });

  test("DTDC: booked sends nothing, in-transit Shipped, Not Delivered never says Delivered, duplicates silent", async () => {
    const order = await makeOrder({ carrier: "DTDC" });
    const awb = `D${sfx}${++seq}`;
    const sh = await one(
      `INSERT INTO order_shipments (order_id, provider, carrier_service, service_name, external_order_reference, shipment_reference, awb, creation_status, request_fingerprint)
       VALUES ($1,'DTDC','DTDC_STANDARD','DTDC Standard',$2,$2,$2,'CREATED','fp') RETURNING id`,
      [order.id, awb],
    );
    const ev = (over) => ({ code: "X", action: "Event", location: "Hub", timestamp: new Date(Date.now() + ++seq * 1000), normalizedStatus: null, isException: false, customerMessage: "msg", fingerprint: randomBytes(16).toString("hex"), rawPayload: {}, ...over });
    const refresh = (events) => tracking.applyDtdcTracking({ orderId: order.id, shipmentId: sh.id, awb, events, summary: { statusType: null, status: "x", location: null, eventTimestamp: new Date(), exceptionMessage: null, tracking: {} } });
    await refresh([ev({ code: "BKD", action: "Booked" })]);
    assert.deepEqual(await keys(order), []);
    const transit = ev({ code: "INTRA", action: "In transit", normalizedStatus: "SHIPPED" });
    await refresh([transit]);
    await refresh([transit]);
    await refresh([ev({ code: "NDL", action: "Not Delivered - customer unavailable", isException: true, customerMessage: "Delivery attempt unsuccessful" })]);
    const sent = await keys(order);
    assert.deepEqual(sent, ["ORDER_SHIPPED", "DELIVERY_FAILED"]);
    assert.equal(sent.includes("ORDER_DELIVERED"), false);
  });

  test("Rapido manual milestones and delivery failure; no invented tracking number", async () => {
    const order = await makeOrder({ carrier: "RAPIDO" });
    await setStatus(order, "PROCESSING");
    await history(order, "PROCESSING", "ADMIN", { sourceKey: `admin-rapido:${order.id}:PROCESSING`, metadata: { delivery_method: "LOCAL_MANUAL" } });
    await setStatus(order, "SHIPPED");
    await history(order, "SHIPPED", "ADMIN", { sourceKey: `admin-rapido:${order.id}:SHIPPED`, metadata: { delivery_method: "LOCAL_MANUAL" } });
    await history(order, "OUT_FOR_DELIVERY", "ADMIN", { sourceKey: `admin-rapido-delivery-failed:${order.id}:1`, metadata: { event_type: "DELIVERY_FAILED" } });
    await history(order, "OUT_FOR_DELIVERY", "ADMIN", { sourceKey: `admin-rapido-delivery-failed:${order.id}:2`, metadata: { event_type: "DELIVERY_FAILED" } });
    assert.deepEqual(await keys(order), ["ORDER_PROCESSING", "ORDER_SHIPPED", "DELIVERY_FAILED", "DELIVERY_FAILED"]);
    await drain();
    const shipped = transport.captured.find((m) => m.html.includes(order.order_number) && /shipped|on its way/i.test(m.subject));
    assert.ok(shipped);
    assert.equal(/tracking (number|id)/i.test(shipped.text), false);
  });

  test("a missing recipient is recorded as skipped and never sent", async () => {
    const guest = await makeOrder({ userId: null });
    await setStatus(guest, "PROCESSING");
    await history(guest, "PROCESSING", "ADMIN");
    assert.deepEqual(await rows(guest), [{ template_key: "ORDER_PROCESSING", status: "SKIPPED", skip_reason: "NO_RECIPIENT", recipient_type: "CUSTOMER" }]);
    await drain();
    assert.equal(transport.captured.filter((m) => m.html.includes(guest.order_number)).length, 0);
  });

  test("legacy email_templates rows are ignored: copy and sending are fixed in code", async () => {
    await pool.query(
      `INSERT INTO email_templates (template_key, enabled, subject, intro) VALUES
         ('ORDER_SHIPPED', FALSE, 'Hacked {{order_number}}', 'Edited intro'),
         ('ORDER_PROCESSING', TRUE, 'Packing {{order_number}}', 'Edited intro')
       ON CONFLICT (template_key) DO UPDATE SET enabled=EXCLUDED.enabled, subject=EXCLUDED.subject, intro=EXCLUDED.intro`,
    );
    try {
      const order = await makeOrder();
      await setStatus(order, "PROCESSING");
      await history(order, "PROCESSING", "ADMIN");
      await setStatus(order, "SHIPPED");
      await history(order, "SHIPPED", "ADMIN");
      assert.deepEqual((await rows(order)).map((r) => r.status), ["PENDING", "PENDING"]);
      await drain();
      const mails = transport.captured.filter((m) => m.html.includes(order.order_number));
      assert.equal(mails.length, 2);
      assert.ok(mails.every((m) => !/Hacked|Packing|Edited/.test(m.subject + m.html + m.text)));
      assert.ok(mails.some((m) => m.subject === `We're preparing your order ${order.order_number}`));
      assert.ok(mails.some((m) => m.subject === `Your order ${order.order_number} has been shipped`));
    } finally {
      await pool.query("DELETE FROM email_templates");
    }
  });

  test("provider failure (unclassified error): stored FAILED, automatic backoff retries succeed, business state untouched", async () => {
    const order = await makeOrder();
    transport.setTransportForTests(async () => { throw Object.assign(new Error("Invalid login: 535 5.7.8 hunter2"), { code: "EAUTH" }); });
    await setStatus(order, "PROCESSING");
    await history(order, "PROCESSING", "ADMIN");
    await drain();
    let row = await one("SELECT * FROM email_notifications WHERE order_id=$1", [order.id]);
    assert.equal(row.status, "FAILED");
    assert.equal(row.attempts, 1);
    assert.match(row.last_error, /EAUTH/);
    assert.ok(new Date(row.next_attempt_at) > new Date());
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "PROCESSING");
    // not due yet: a worker run does nothing
    assert.equal((await notif.processDue({ orderIds: mine })).processed, 0);
    transport.setTransportForTests(async () => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); });
    await pool.query("UPDATE email_notifications SET next_attempt_at = NOW() WHERE id=$1", [row.id]); // backoff elapsed
    await drain();
    row = await one("SELECT * FROM email_notifications WHERE id=$1", [row.id]);
    assert.match(row.last_error, /ETIMEDOUT/);
    assert.equal(row.attempts, 2);
    transport.useCaptureForTests();
    await pool.query("UPDATE email_notifications SET next_attempt_at = NOW() WHERE id=$1", [row.id]);
    await drain();
    row = await one("SELECT * FROM email_notifications WHERE id=$1", [row.id]);
    assert.equal(row.status, "ACCEPTED");
    assert.ok(row.provider_message_id && row.sent_at);
    assert.equal(row.last_error, null);
    // an accepted notification is never sent again
    await drain();
    assert.equal(transport.captured.filter((m) => m.html.includes(order.order_number)).length, 1);
  });

  // ---- Resend delivery semantics (fake Resend client, no network) ----
  const resendOk = (id) => ({ data: { id }, error: null, headers: {} });
  const resendFail = (name, statusCode, headers = {}) => ({ data: null, error: { name, statusCode, message: `${name} (test)` }, headers });
  function useFakeResend(respond) {
    const calls = [];
    transport.setTransportForTests(null);
    transport.setClientForTests({
      emails: { send: async (payload, options) => { calls.push({ payload, options }); return respond(calls.length, payload, options); } },
    });
    return calls;
  }
  async function processingOrderRow() {
    const order = await makeOrder();
    await setStatus(order, "PROCESSING");
    await history(order, "PROCESSING", "ADMIN");
    const row = await one("SELECT * FROM email_notifications WHERE order_id=$1", [order.id]);
    return { order, row };
  }
  const reload = (id) => one("SELECT * FROM email_notifications WHERE id=$1", [id]);
  const makeDue = (id) => pool.query("UPDATE email_notifications SET next_attempt_at = NOW() WHERE id=$1", [id]);

  test.describe("Resend delivery", () => {
    const saved = {};
    test.beforeEach(() => {
      Object.assign(saved, { key: env.resendApiKey, from: env.resendFromEmail, name: env.resendFromName });
      env.resendApiKey = "re_db_test_key_not_real_123";
      env.resendFromEmail = "orders@shop.example.test";
    });
    test.afterEach(() => {
      env.resendApiKey = saved.key;
      env.resendFromEmail = saved.from;
      env.resendFromName = saved.name;
      transport.resetClientForTests();
    });

    test("acceptance stores the Resend id and sender/recipient, and is never recorded as delivered", async () => {
      const calls = useFakeResend(() => resendOk("re_msg_111"));
      const { order, row } = await processingOrderRow();
      await drain();
      const done = await reload(row.id);
      assert.equal(done.status, "ACCEPTED");
      assert.equal(done.provider, "resend");
      assert.equal(done.provider_message_id, "re_msg_111");
      assert.ok(done.sent_at);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].payload.to, [email]);
      assert.equal(calls[0].payload.from, "Shringar General Store <orders@shop.example.test>");
      assert.ok(calls[0].payload.html.includes(order.order_number) && calls[0].payload.text.includes(order.order_number));
      assert.equal(calls[0].options.idempotencyKey, `sgs-notification-${row.id}`);
      assert.equal(JSON.stringify(done).includes("re_db_test_key"), false);
    });

    test("a timeout/network failure is retried with the SAME idempotency key, so no duplicate email", async () => {
      const calls = useFakeResend((n) => (n === 1 ? resendFail("application_error", null) : resendOk("re_msg_222")));
      const { row } = await processingOrderRow();
      await drain();
      let current = await reload(row.id);
      assert.equal(current.status, "FAILED");
      assert.equal(current.attempts, 1);
      assert.ok(new Date(current.next_attempt_at) > new Date());
      await makeDue(row.id);
      await drain();
      current = await reload(row.id);
      assert.equal(current.status, "ACCEPTED");
      assert.equal(current.attempts, 2);
      assert.equal(current.provider_message_id, "re_msg_222");
      assert.equal(calls.length, 2);
      assert.equal(calls[0].options.idempotencyKey, calls[1].options.idempotencyKey);
    });

    test("invalid API key, unverified sender and rate limits keep the email queued without using attempts", async () => {
      let response = resendFail("invalid_api_key", 401);
      useFakeResend(() => response);
      const { row } = await processingOrderRow();
      await drain();
      let current = await reload(row.id);
      assert.equal(current.status, "FAILED");
      assert.equal(current.attempts, 0);
      assert.match(current.last_error, /EAUTH/);
      assert.ok(new Date(current.next_attempt_at) > new Date());
      assert.equal((await notif.processDue({ orderIds: mine })).processed, 0); // not due yet

      response = resendFail("validation_error", 403);
      await makeDue(row.id);
      await drain();
      current = await reload(row.id);
      assert.equal(current.attempts, 0);
      assert.match(current.last_error, /ESENDER/);

      response = resendFail("rate_limit_exceeded", 429, { "retry-after": "120" });
      await makeDue(row.id);
      await drain();
      current = await reload(row.id);
      assert.equal(current.attempts, 0);
      assert.match(current.last_error, /ERATELIMIT/);
      const waitSeconds = (new Date(current.next_attempt_at) - Date.now()) / 1000;
      assert.ok(waitSeconds > 90 && waitSeconds <= 125, `retry-after honoured (${waitSeconds}s)`);

      response = resendOk("re_msg_333"); // key fixed / limit cleared
      await makeDue(row.id);
      await drain();
      current = await reload(row.id);
      assert.equal(current.status, "ACCEPTED");
      assert.equal(current.attempts, 1);
      assert.equal(current.last_error, null);
    });

    test("a rejected message and a duplicate-risk response stop immediately and are never retried", async () => {
      let response = resendFail("validation_error", 422);
      const calls = useFakeResend(() => response);
      const rejected = await processingOrderRow();
      await drain();
      let current = await reload(rejected.row.id);
      assert.equal(current.status, "FAILED");
      assert.equal(current.skip_reason, "PROVIDER_REJECTED");
      assert.equal(current.attempts, notif.MAX_ATTEMPTS);
      await makeDue(rejected.row.id);
      await drain();
      assert.equal(calls.length, 1);

      response = resendFail("invalid_idempotent_request", 409);
      const risky = await processingOrderRow();
      await drain();
      current = await reload(risky.row.id);
      assert.equal(current.skip_reason, "DUPLICATE_RISK");
      await makeDue(risky.row.id);
      await drain();
      assert.equal(calls.length, 2);
    });

    test("Resend stays within the retry limit; without a key emails stay queued with no attempt used", async () => {
      const calls = useFakeResend(() => resendFail("internal_server_error", 500));
      const { row } = await processingOrderRow();
      for (let i = 0; i < notif.MAX_ATTEMPTS + 2; i += 1) {
        await makeDue(row.id);
        await drain();
      }
      const current = await reload(row.id);
      assert.equal(current.status, "FAILED");
      assert.equal(current.attempts, notif.MAX_ATTEMPTS);
      assert.equal(calls.length, notif.MAX_ATTEMPTS);

      const queued = await processingOrderRow();
      env.resendApiKey = "";
      assert.deepEqual(await notif.processDue({ orderIds: mine }), { processed: 0, accepted: 0, failed: 0, skipped: 0, expired: 0 });
      const waiting = await reload(queued.row.id);
      assert.equal(waiting.status, "PENDING");
      assert.equal(waiting.attempts, 0);
      assert.equal(calls.length, notif.MAX_ATTEMPTS);
    });

    test("concurrent workers send one Resend request per notification; admin alerts go to the admin address", async () => {
      const calls = useFakeResend((n) => resendOk(`re_msg_c${n}`));
      const order = await makeOrder({ shipping: "PENDING", payment: "PENDING" });
      const payload = { sourceKey: `payment-confirmed:${order.paymentId}` };
      await pool.query("UPDATE orders SET shipping_status='CONFIRMED', payment_status='PAID' WHERE id=$1", [order.id]);
      await history(order, "CONFIRMED", "SYSTEM", payload);
      await Promise.all([1, 2, 3, 4].map(() => notif.processDue({ limit: 100, orderIds: mine })));
      const mine3 = calls.filter((c) => c.payload.html.includes(order.order_number));
      assert.equal(mine3.length, 3);
      assert.equal(new Set(mine3.map((c) => c.options.idempotencyKey)).size, 3);
      assert.deepEqual(mine3.map((c) => c.payload.to[0]).sort(), [email, email, "ops@example.test"].sort());
    });
  });

  // ---- Expiry of stale time-sensitive emails ----
  test.describe("Stale notification expiry", () => {
    const saved = {};
    test.beforeEach(() => {
      Object.assign(saved, { key: env.resendApiKey, from: env.resendFromEmail, query: pool.query });
      env.resendApiKey = "re_db_test_key_not_real_123";
      env.resendFromEmail = "orders@shop.example.test";
    });
    test.afterEach(() => {
      pool.query = saved.query;
      env.resendApiKey = saved.key;
      env.resendFromEmail = saved.from;
      transport.resetClientForTests();
    });

    const queueRow = async (order, template, ageHours = 0) => {
      const key = `expiry-test:${randomBytes(6).toString("hex")}`;
      assert.equal(await notif.enqueue(pool, { key, template, orderId: order.id, recipientType: template.startsWith("ADMIN_") ? "ADMIN" : "CUSTOMER" }), true);
      const row = await one("SELECT * FROM email_notifications WHERE idempotency_key=$1", [key]);
      if (ageHours) await pool.query("UPDATE email_notifications SET created_at = NOW() - ($2 || ' hours')::interval WHERE id=$1", [row.id, String(ageHours)]);
      return { ...row, key };
    };
    const state = (id) => one("SELECT * FROM email_notifications WHERE id=$1", [id]);
    const okFake = () => useFakeResend((n) => resendOk(`re_msg_x${n}`));

    test("only the time-sensitive shipping notices have an expiry rule", () => {
      assert.deepEqual(Object.keys(notif.EXPIRY_RULES).sort(), [
        "DELIVERY_FAILED", "ORDER_OUT_FOR_DELIVERY", "REPLACEMENT_DELIVERY_FAILED", "REPLACEMENT_OUT_FOR_DELIVERY",
      ]);
      assert.equal(Object.isFrozen(notif.EXPIRY_RULES), true);
    });

    test("stale Out for Delivery and Delivery Attempt Failed are expired, not sent; fresh ones are sent", async () => {
      const calls = okFake();
      const order = await makeOrder();
      const stale = [
        await queueRow(order, "ORDER_OUT_FOR_DELIVERY", 12.5),
        await queueRow(order, "REPLACEMENT_OUT_FOR_DELIVERY", 13),
        await queueRow(order, "DELIVERY_FAILED", 25),
        await queueRow(order, "REPLACEMENT_DELIVERY_FAILED", 48),
      ];
      const fresh = [
        await queueRow(order, "ORDER_OUT_FOR_DELIVERY", 11.5),
        await queueRow(order, "DELIVERY_FAILED", 23),
      ];
      await drain();
      for (const row of stale) {
        const done = await state(row.id);
        assert.equal(done.status, "EXPIRED", row.template_key);
        assert.equal(done.skip_reason, "EXPIRED_TIME_SENSITIVE");
        assert.match(done.last_error, /^Not sent: this (out-for-delivery|delivery-attempt-failed) notice expired after (12|24) hours in the queue\.$/);
        assert.equal(done.attempts, 0);
        assert.equal(done.provider_message_id, null);
        assert.equal(done.sent_at, null);
      }
      for (const row of fresh) assert.equal((await state(row.id)).status, "ACCEPTED", row.template_key);
      assert.equal(calls.length, 2);
      // history is kept, and replaying the same business event cannot resurrect it
      assert.equal(await notif.enqueue(pool, { key: stale[0].key, template: "ORDER_OUT_FOR_DELIVERY", orderId: order.id }), false);
      assert.equal((await one("SELECT COUNT(*)::int n FROM email_notifications WHERE idempotency_key=$1", [stale[0].key])).n, 1);
      await drain();
      assert.equal((await state(stale[0].id)).status, "EXPIRED");
      assert.equal(calls.length, 2);
    });

    test("every other notification (order, payment, refund, return, exchange, admin) is sent however old", async () => {
      const calls = okFake();
      const order = await makeOrder();
      const others = Object.keys(templates.TEMPLATES).filter((key) => !(key in notif.EXPIRY_RULES));
      assert.ok(others.length >= 28);
      const rowsQueued = [];
      for (const key of others) rowsQueued.push(await queueRow(order, key, 24 * 400));
      await drain();
      for (const row of rowsQueued) assert.equal((await state(row.id)).status, "ACCEPTED", row.template_key);
      assert.equal(calls.length, others.length);
    });

    test("a notification that fails while fresh is expired on retry once its window has passed", async () => {
      const calls = useFakeResend(() => resendFail("internal_server_error", 500));
      const order = await makeOrder();
      const row = await queueRow(order, "ORDER_OUT_FOR_DELIVERY", 11);
      await drain();
      let current = await state(row.id);
      assert.equal(current.status, "FAILED");
      assert.equal(current.attempts, 1);
      assert.equal(calls.length, 1);
      // time passes; the retry becomes due after the 12-hour window has closed
      await pool.query("UPDATE email_notifications SET created_at = NOW() - INTERVAL '13 hours', next_attempt_at = NOW() WHERE id=$1", [row.id]);
      await drain();
      current = await state(row.id);
      assert.equal(current.status, "EXPIRED");
      assert.equal(current.attempts, 1, "no further attempt was made");
      assert.equal(calls.length, 1);
      assert.match(current.last_error, /expired after 12 hours.*Last provider error: .*internal_server_error|expired after 12 hours.*EPROVIDER/);
    });

    test("recovery after a provider outage sends the lasting emails and expires the stale shipping notices", async () => {
      let healthy = false;
      const calls = useFakeResend((n) => (healthy ? resendOk(`re_msg_r${n}`) : resendFail("invalid_api_key", 401)));
      const order = await makeOrder();
      const ofd = await queueRow(order, "ORDER_OUT_FOR_DELIVERY");
      const failed = await queueRow(order, "DELIVERY_FAILED");
      const lasting = await queueRow(order, "ORDER_PROCESSING");
      await drain(); // outage: all blocked, none sent, no attempts used
      for (const row of [ofd, failed, lasting]) {
        const blocked = await state(row.id);
        assert.equal(blocked.status, "FAILED");
        assert.equal(blocked.attempts, 0);
      }
      // the outage lasts: both shipping notices go stale, then Resend recovers
      await pool.query("UPDATE email_notifications SET created_at = NOW() - INTERVAL '30 hours', next_attempt_at = NOW() WHERE id = ANY($1::uuid[])", [[ofd.id, failed.id, lasting.id]]);
      healthy = true;
      const before = calls.length;
      await drain();
      assert.equal((await state(ofd.id)).status, "EXPIRED");
      assert.equal((await state(failed.id)).status, "EXPIRED");
      assert.equal((await state(lasting.id)).status, "ACCEPTED");
      assert.equal(calls.length - before, 1, "only the lasting email was sent after recovery");
      assert.match((await state(ofd.id)).last_error, /Last provider error: .*EAUTH/);
    });

    test("while Resend is not configured stale rows are still expired and never sent after it is configured", async () => {
      const calls = okFake();
      const order = await makeOrder();
      const stale = await queueRow(order, "ORDER_OUT_FOR_DELIVERY", 20);
      const lasting = await queueRow(order, "ORDER_SHIPPED", 20);
      env.resendApiKey = "";
      const result = await notif.processDue({ orderIds: mine });
      assert.equal(result.processed, 0);
      assert.equal(result.expired, 1);
      assert.equal((await state(stale.id)).status, "EXPIRED");
      assert.equal((await state(lasting.id)).status, "PENDING");
      assert.equal((await state(lasting.id)).attempts, 0);
      env.resendApiKey = "re_db_test_key_not_real_123";
      await drain();
      assert.equal((await state(lasting.id)).status, "ACCEPTED");
      assert.equal((await state(stale.id)).status, "EXPIRED");
      assert.equal(calls.length, 1);
    });

    test("concurrent workers never send an expired notification and send each fresh one exactly once", async () => {
      const calls = okFake();
      const order = await makeOrder();
      const stale = [];
      const fresh = [];
      for (let i = 0; i < 6; i += 1) {
        stale.push(await queueRow(order, i % 2 ? "DELIVERY_FAILED" : "ORDER_OUT_FOR_DELIVERY", 40));
        fresh.push(await queueRow(order, i % 2 ? "DELIVERY_FAILED" : "ORDER_OUT_FOR_DELIVERY", 1));
      }
      await Promise.all(Array.from({ length: 8 }, () => notif.processDue({ limit: 100, orderIds: mine })));
      for (const row of stale) assert.equal((await state(row.id)).status, "EXPIRED");
      for (const row of fresh) assert.equal((await state(row.id)).status, "ACCEPTED");
      assert.equal(calls.length, 6);
      assert.equal(new Set(calls.map((c) => c.options.idempotencyKey)).size, 6);
      const sentKeys = new Set(calls.map((c) => c.options.idempotencyKey));
      for (const row of stale) assert.equal(sentKeys.has(`sgs-notification-${row.id}`), false);
    });

    test("a row claimed just before its deadline is re-checked and expired immediately before sending", async () => {
      const calls = okFake();
      const order = await makeOrder();
      const row = await queueRow(order, "ORDER_OUT_FOR_DELIVERY", 11.99);
      // Control: untouched, this row is still inside its window and would be sent.
      const control = await queueRow(order, "ORDER_OUT_FOR_DELIVERY", 11.99);
      let armed = true;
      const original = pool.query.bind(pool);
      pool.query = async (sql, params) => {
        // After the worker has claimed the row (it is no longer PENDING) and while it
        // loads the email content, the deadline passes.
        if (armed && /FROM order_items/.test(String(sql))) {
          armed = false;
          await original("UPDATE email_notifications SET created_at = NOW() - INTERVAL '13 hours' WHERE id=$1", [row.id]);
        }
        return original(sql, params);
      };
      await notif.processDue({ limit: 1, orderIds: [order.id] }); // claims the oldest only
      pool.query = original;
      const raced = await state(row.id);
      const other = await state(control.id);
      const expiredOne = [raced, other].find((r) => r.status === "EXPIRED");
      assert.ok(expiredOne, "the row that went stale after being claimed is expired, not sent");
      assert.equal(expiredOne.attempts, 1, "it had been claimed once");
      assert.equal(calls.length, 0);
      await drain();
      assert.equal(calls.length, 1, "only the row that stayed fresh is sent");
      assert.equal(calls.some((c) => c.options.idempotencyKey === `sgs-notification-${expiredOne.id}`), false);
    });
  });

  test("attempts stop after the maximum", async () => {
    const order = await makeOrder();
    transport.setTransportForTests(async () => { throw new Error("down"); });
    await setStatus(order, "SHIPPED");
    await history(order, "SHIPPED", "ADMIN");
    for (let i = 0; i < notif.MAX_ATTEMPTS + 2; i += 1) {
      await pool.query("UPDATE email_notifications SET next_attempt_at = NOW() WHERE order_id=$1", [order.id]);
      await notif.processDue({ orderIds: mine });
    }
    const row = await one("SELECT status, attempts FROM email_notifications WHERE order_id=$1", [order.id]);
    assert.equal(row.status, "FAILED");
    assert.equal(row.attempts, notif.MAX_ATTEMPTS);
  });

  test("concurrent workers send each email once", async () => {
    const order = await makeOrder();
    await setStatus(order, "DELIVERED");
    await history(order, "DELIVERED", "ADMIN");
    await Promise.all([notif.processDue({ orderIds: mine }), notif.processDue({ orderIds: mine }), notif.processDue({ orderIds: mine })]);
    assert.equal(transport.captured.filter((m) => m.to === email).length, 1);
  });

  test("a notification failure cannot roll back or abort the business transaction", async () => {
    const order = await makeOrder();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE orders SET shipping_status='PROCESSING' WHERE id=$1", [order.id]);
      // Force the outbox insert to blow up (bad enum-like value).
      await client.query("ALTER TABLE email_notifications ADD CONSTRAINT tmp_block CHECK (template_key <> 'ORDER_PROCESSING') NOT VALID");
      await orders.insertOrderStatusHistory({ orderId: order.id, status: "PROCESSING", source: "ADMIN", description: "p", sourceKey: `blk:${order.id}` }, client);
      await client.query("COMMIT");
    } finally {
      await pool.query("ALTER TABLE email_notifications DROP CONSTRAINT IF EXISTS tmp_block");
      client.release();
    }
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "PROCESSING");
    assert.equal((await one("SELECT COUNT(*)::int n FROM order_status_history WHERE order_id=$1", [order.id])).n, 1);
    assert.deepEqual(await keys(order), []);
  });

  async function newRequest(type = "RETURN") {
    await svc.savePolicy({ is_published: true, policy_text: "Test policy", return_window_days: null, exchange_window_days: null, refund_includes_shipping: null, reverse_shipping_payer: null, exchange_price_difference_mode: null, excluded_notes: "" }, admin.id);
    const order = await makeOrder({ shipping: "DELIVERED" });
    await pool.query(`INSERT INTO order_status_history (order_id, status, source, description, event_timestamp) VALUES ($1,'DELIVERED','ADMIN','d', NOW())`, [order.id]);
    const lookup = await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile });
    const req = await svc.submitRequest(lookup.token, { type, reason_code: "DAMAGED", comments: "", items: [{ order_item_id: order.itemId, quantity: 1 }] });
    return { order, req };
  }
  const reqKeys = async (req) => (await pool.query("SELECT template_key FROM email_notifications WHERE request_id=$1 ORDER BY created_at", [req.id])).rows.map((r) => r.template_key);

  test("return lifecycle: each customer-visible step emails once; internal notes never leak", async () => {
    const { order, req } = await newRequest("RETURN");
    assert.deepEqual((await reqKeys(req)).sort(), ["ADMIN_REQUEST_RECEIVED", "REQUEST_RECEIVED"]);
    await svc.approve(req.id, admin, "Please keep the box.");
    await svc.arrangeShipment(req.id, admin, { carrier: "RAPIDO", instructions: "Hand over at the door" });
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED", notes: "INTERNAL-ONLY-NOTE" });
    const sent = await reqKeys(req);
    for (const k of ["REQUEST_APPROVED", "RETURN_PICKUP_ARRANGED", "RETURN_RECEIVED", "INSPECTION_APPROVED"]) assert.ok(sent.includes(k), k);
    assert.equal(sent.some((k) => k.startsWith("REFUND_") || k.startsWith("EXCHANGE")), false);
    await drain();
    const all = transport.captured.map((m) => m.html + m.text).join("\n");
    assert.equal(all.includes("INTERNAL-ONLY-NOTE"), false);
    assert.ok(all.includes("Please keep the box."));
    assert.equal(transport.captured.filter((m) => m.to === email).every((m) => m.html.includes(req.reference) || m.html.includes(order.order_number)), true);
  });

  test("return rejection and pickup failure send their own emails", async () => {
    const { req } = await newRequest("RETURN");
    await svc.reject(req.id, admin, "Item is outside the policy");
    assert.ok((await reqKeys(req)).includes("REQUEST_REJECTED"));
    const second = await newRequest("RETURN");
    await svc.approve(second.req.id, admin, "ok");
    await svc.arrangeShipment(second.req.id, admin, { carrier: "RAPIDO", instructions: "x" });
    await svc.markPickupFailed(second.req.id, admin, "Nobody home");
    assert.ok((await reqKeys(second.req)).includes("RETURN_PICKUP_FAILED"));
  });

  test("refund emails: Processing at initiation, Completed only after Razorpay confirms, Failed on rejection; no gateway payload", async () => {
    const { req, order } = await newRequest("RETURN");
    await svc.approve(req.id, admin);
    await svc.arrangeShipment(req.id, admin, { carrier: "RAPIDO", instructions: "x" });
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED", notes: "ok" });
    await svc.recordTransportCharge(req.id, admin, 0, "test: courier charge waived for this fixture");
    let n = 0;
    const refunds = [];
    const gw = {
      payments: {
        refund: async (_id, params) => {
          const r = { id: `rfnd_${sfx}_${++n}`, notes: params.notes, status: gw.next, amount: params.amount };
          if (gw.reject) throw Object.assign(new Error("bad"), { statusCode: 400 });
          refunds.push(r);
          return r;
        },
        fetchMultipleRefund: async () => ({ items: refunds }),
      },
      refunds: { fetch: async (id) => refunds.find((r) => r.id === id) },
      next: "pending",
      reject: false,
    };
    svc.setGateway({ payments: gw.payments, refunds: gw.refunds });
    gw.reject = true;
    await svc.initiateRefund(req.id, admin, { amount_paise: 50000, confirm: true }).catch(() => {});
    assert.ok((await reqKeys(req)).includes("REFUND_FAILED"));
    gw.reject = false;
    await svc.initiateRefund(req.id, admin, { amount_paise: 50000, confirm: true });
    let sent = await reqKeys(req);
    assert.ok(sent.includes("REFUND_PROCESSING"));
    assert.equal(sent.includes("REFUND_COMPLETED"), false);
    const refund = await one("SELECT * FROM return_refunds WHERE request_id=$1 AND status='PROCESSING'", [req.id]);
    refunds[refunds.length - 1].status = "processed";
    await svc.handleRefundWebhook({ event: "refund.processed", payload: { refund: { entity: refunds[refunds.length - 1] } } }).catch(() => {});
    await svc.reconcileRefund(req.id, admin).catch(() => {});
    sent = await reqKeys(req);
    assert.equal(sent.filter((k) => k === "REFUND_COMPLETED").length, 1);
    await svc.reconcileRefund(req.id, admin).catch(() => {});
    assert.equal((await reqKeys(req)).filter((k) => k === "REFUND_COMPLETED").length, 1);
    await drain();
    const completed = transport.captured.find((m) => /^Your refund of .* is complete$/.test(m.subject) && m.html.includes(req.reference));
    assert.ok(completed);
    // The opaque refund reference is shown for the customer's bank; no gateway payload or payment ids.
    assert.equal(/razorpay|pay_[a-z0-9]|signature|payload|"entity"/i.test(completed.html + completed.text), false);
    assert.ok(refund);
    assert.ok(order);
  });

  test("exchange: replacement emails come from the replacement order; Exchange Completed only after it is Delivered", async () => {
    const { req } = await newRequest("EXCHANGE");
    await svc.approve(req.id, admin, "ok");
    await svc.arrangeShipment(req.id, admin, { carrier: "RAPIDO", instructions: "x" });
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED", notes: "ok" });
    await svc.createReplacementOrder(req.id, admin).catch(() => {});
    const repl = await one("SELECT id, order_number FROM orders WHERE exchange_request_id=$1", [req.id]);
    assert.ok(repl, "replacement order exists");
    mine.push(repl.id);
    assert.equal((await reqKeys(req)).includes("EXCHANGE_COMPLETED"), false);
    await pool.query("UPDATE orders SET shipping_status='SHIPPED' WHERE id=$1", [repl.id]);
    await orders.insertOrderStatusHistory({ orderId: repl.id, status: "SHIPPED", source: "ADMIN", description: "s", sourceKey: `r:${repl.id}:s` }, pool);
    await pool.query("UPDATE orders SET shipping_status='DELIVERED' WHERE id=$1", [repl.id]);
    await orders.insertOrderStatusHistory({ orderId: repl.id, status: "DELIVERED", source: "ADMIN", description: "d", sourceKey: `r:${repl.id}:d` }, pool);
    const replKeys = (await pool.query("SELECT template_key FROM email_notifications WHERE order_id=$1 AND recipient_type='CUSTOMER'", [repl.id])).rows.map((r) => r.template_key);
    assert.ok(replKeys.includes("REPLACEMENT_SHIPPED") && replKeys.includes("REPLACEMENT_DELIVERED"));
    assert.equal(replKeys.some((k) => k.startsWith("ORDER_")), false);
    await drain();
    const shippedMail = transport.captured.find((m) => m.subject.toLowerCase().includes("replacement"));
    assert.ok(shippedMail);
    assert.equal(/payment|paid|₹/i.test(shippedMail.text.replace(/no (new )?payment[^.]*\./i, "")), false);
  });

  test("the service exposes no template-editing, preview, test-send or admin listing API", () => {
    for (const name of ["listTemplates", "updateTemplate", "preview", "sendTest", "listNotifications", "retry"]) {
      assert.equal(name in notif, false, name);
    }
    for (const name of ["validateCopy", "ALLOWED_PLACEHOLDERS"]) assert.equal(name in templates, false, name);
    assert.equal(typeof notif.processDue, "function");
  });
}
