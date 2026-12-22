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
  const orders = require("../../src/repositories/orderRepository");
  const tracking = require("../../src/repositories/orderTrackingRepository");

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

  test("every template renders text and HTML; admin copy is validated and escaped", () => {
    for (const key of Object.keys(templates.TEMPLATES)) {
      const out = templates.render(key, templates.SAMPLE_CONTEXT);
      assert.ok(out.subject && out.html.includes("<table") && out.text.length > 20, key);
      assert.equal(/\{\{|undefined/.test(out.html + out.text), false, key);
    }
    assert.ok(templates.validateCopy("<script>alert(1)</script>", { max: 200 }));
    assert.ok(templates.validateCopy("Visit http://evil.test now", { max: 200 }));
    assert.ok(templates.validateCopy("Hello {{secret}}", { max: 200 }));
    assert.equal(templates.validateCopy("Hi {{customer_name}}, thanks for {{order_number}}.", { max: 200 }), null);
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

  test("missing recipient, disabled template and disabled email are recorded as skipped, never sent", async () => {
    const guest = await makeOrder({ userId: null });
    await setStatus(guest, "PROCESSING");
    await history(guest, "PROCESSING", "ADMIN");
    assert.deepEqual(await rows(guest), [{ template_key: "ORDER_PROCESSING", status: "SKIPPED", skip_reason: "NO_RECIPIENT", recipient_type: "CUSTOMER" }]);
    await notif.updateTemplate("ORDER_SHIPPED", { enabled: false }, admin.id);
    const order = await makeOrder();
    await setStatus(order, "SHIPPED");
    await history(order, "SHIPPED", "ADMIN");
    assert.equal((await rows(order))[0].skip_reason, "TEMPLATE_DISABLED");
    await drain();
    assert.equal(transport.captured.filter((m) => m.html.includes(order.order_number)).length, 0);
    await notif.updateTemplate("ORDER_SHIPPED", { enabled: true }, admin.id);
  });

  test("template editing: safe copy is applied, unsafe copy is rejected", async () => {
    await notif.updateTemplate("ORDER_PROCESSING", { enabled: true, subject: "Packing {{order_number}}", intro: "Hi {{customer_name}}, we are packing your order." }, admin.id);
    await assert.rejects(notif.updateTemplate("ORDER_PROCESSING", { subject: "<b>x</b>" }, admin.id), { statusCode: 400 });
    await assert.rejects(notif.updateTemplate("ORDER_PROCESSING", { intro: "Hi {{password}}" }, admin.id), { statusCode: 400 });
    await assert.rejects(notif.updateTemplate("NOPE", {}, admin.id), { statusCode: 404 });
    const order = await makeOrder();
    await setStatus(order, "PROCESSING");
    await history(order, "PROCESSING", "ADMIN");
    await drain();
    const mail = transport.captured.find((m) => m.subject.startsWith("Packing"));
    assert.ok(mail && mail.subject.includes(order.order_number) && mail.html.includes("we are packing your order"));
    const preview = await notif.preview("ORDER_PROCESSING", { intro: "Draft for {{customer_name}}" });
    assert.ok(preview.html.includes("Draft for"));
    assert.equal(preview.html.includes(email), false);
    await notif.updateTemplate("ORDER_PROCESSING", { enabled: true, subject: null, intro: null }, admin.id);
  });

  test("provider timeout / SMTP auth failure: stored FAILED, backoff, retry succeeds, business state untouched", async () => {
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
    await notif.retry(row.id);
    await drain();
    row = await one("SELECT * FROM email_notifications WHERE id=$1", [row.id]);
    assert.match(row.last_error, /ETIMEDOUT/);
    transport.useCaptureForTests();
    await notif.retry(row.id);
    await drain();
    row = await one("SELECT * FROM email_notifications WHERE id=$1", [row.id]);
    assert.equal(row.status, "ACCEPTED");
    assert.ok(row.provider_message_id && row.sent_at);
    assert.equal(row.last_error, null);
    await assert.rejects(notif.retry(row.id), { statusCode: 409 });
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

  test("test sends: validated address, logged as TEST, provider acceptance is not delivery", async () => {
    await assert.rejects(notif.sendTest("ORDER_SHIPPED", "not-an-email", admin.id), { statusCode: 400 });
    const result = await notif.sendTest("ORDER_SHIPPED", "qa@example.test", admin.id);
    assert.equal(result.status, "ACCEPTED");
    assert.match(result.note, /not confirmed/i);
    const sentTest = transport.captured.find((m) => m.to === "qa@example.test");
    assert.ok(sentTest.subject.startsWith("[TEST]"));
    const list = await notif.listNotifications({ status: "ACCEPTED", search: "qa@example.test" });
    assert.equal(list.notifications[0].recipient_type, "TEST");
    assert.equal(JSON.stringify(list).includes("DELIVERED"), false);
    transport.setTransportForTests(async () => { throw Object.assign(new Error("smtp down"), { code: "ECONNECTION" }); });
    await assert.rejects(notif.sendTest("ORDER_SHIPPED", "qa@example.test", admin.id), { statusCode: 502 });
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

  test("notification list filters and counts", async () => {
    const all = await notif.listNotifications({ page: 1, limit: 5 });
    assert.ok(all.notifications.length > 0 && all.counts.ACCEPTED > 0);
    const failed = await notif.listNotifications({ status: "FAILED" });
    assert.ok(failed.notifications.every((n) => n.status === "FAILED"));
    assert.equal(JSON.stringify(all).includes("SMTP_PASSWORD"), false);
  });
}
