// Database-backed tests for Admin > Order > Mark as Processing (HTTP level).
// Scratch/test DB only; email transport is an in-memory capture.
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
  test("order processing workflow database tests", { skip: problem }, () => {});
} else {
  register();
}

function register() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) process.env.DATABASE_SSL = "false";
  process.env.JWT_SECRET = process.env.JWT_SECRET || "x".repeat(40);

  const jwt = require("jsonwebtoken");
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const transport = require("../../src/services/emailTransport");
  const notif = require("../../src/services/notificationService");
  const app = require("../../src/app");

  const sfx = randomBytes(4).toString("hex");
  const email = `proc-${sfx}@example.test`;
  const fx = {};
  const one = async (sql, v = []) => (await pool.query(sql, v)).rows[0];
  let server;
  let base;
  let adminCookie;

  const call = (method, url, { body, cookie = adminCookie } = {}) =>
    fetch(base + url, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const process_ = (order, reason = "Packing started by admin", cookie) =>
    call("PATCH", `/api/admin/orders/${order.id}/status`, { body: { shipping_status: "PROCESSING", reason }, cookie });

  async function makeOrder({ shipping = "CONFIRMED", payment = "PAID", carrier = "DTDC" } = {}) {
    const order = await one(
      `INSERT INTO orders (user_id, subtotal, total_amount, payment_status, shipping_status, shipping_address, shipping_carrier, delivery_method)
       VALUES ($1,500,500,$2,$3,'{"recipient_name":"T"}',$4,'CARRIER') RETURNING id, order_number`,
      [fx.userId, payment, shipping, carrier],
    );
    mine.push(order.id);
    await pool.query(
      `INSERT INTO order_items (order_id, product_id, variant_id, product_name, variant_name, sku, unit_price, quantity, line_total)
       VALUES ($1,$2,$3,'Item','A','SKU',500,1,500)`,
      [order.id, fx.productId, fx.varA],
    );
    await pool.query(
      `INSERT INTO payments (order_id, razorpay_order_id, razorpay_payment_id, amount, status, method, gateway_amount_paise, gateway_currency)
       VALUES ($1,$2,$3,500,'CAPTURED','card',50000,'INR')`,
      [order.id, `order_${randomBytes(6).toString("hex")}`, `pay_${randomBytes(6).toString("hex")}`],
    );
    return order;
  }
  const emails = (order) => pool.query("SELECT template_key, status FROM email_notifications WHERE order_id=$1", [order.id]).then((r) => r.rows);
  const mine = [];
  const drain = async () => { let n; do { n = (await notif.processDue({ limit: 100, orderIds: mine })).processed; } while (n); };

  test.before(async () => {
    const admin = await one("INSERT INTO admins (name, email, password_hash) VALUES ('Proc Admin',$1,'x') RETURNING id, role", [`adm-${sfx}@example.test`]);
    adminCookie = `sgs_admin_token=${jwt.sign({ sub: admin.id, type: "admin", role: admin.role }, env.jwtSecret)}`;
    fx.adminId = admin.id;
    fx.userId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Proc Buyer',$1,$2) RETURNING id", [email, `9${String(parseInt(sfx, 16)).padStart(9, "0").slice(-9)}`])).id;
    const cat = await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`C ${sfx}`, `c-${sfx}`]);
    fx.productId = (await one("INSERT INTO products (name, slug, sku, category_id, price, stock, active) VALUES ($1,$2,$3,$4,500,10,TRUE) RETURNING id", [`P ${sfx}`, `p-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), cat.id])).id;
    fx.varA = (await one("INSERT INTO product_variants (product_id, variant_name, price, stock) VALUES ($1,'A',500,5) RETURNING id", [fx.productId])).id;
    server = await new Promise((resolve) => { const sv = app.listen(0, "127.0.0.1", () => resolve(sv)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  test.beforeEach(() => {
    transport.captured.length = 0;
    transport.useCaptureForTests();
  });
  test.after(async () => {
    transport.setTransportForTests(null);
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });

  test("CONFIRMED -> PROCESSING persists, audits the reason, returns full detail and leaves payment/shipping alone", async () => {
    const order = await makeOrder();
    const res = await process_(order);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.order.shipping_status, "PROCESSING");
    assert.equal(body.data.order.payment_status, "PAID");
    assert.ok(Array.isArray(body.data.order.timeline));
    const processing = body.data.order.timeline.find((e) => e.status === "PROCESSING");
    assert.equal(processing.reason, "Packing started by admin");
    assert.equal(processing.source, "ADMIN");
    // persisted (re-read through the detail and list endpoints)
    const detail = await (await call("GET", `/api/admin/orders/${order.id}`)).json();
    assert.equal(detail.data.order.shipping_status, "PROCESSING");
    const list = await (await call("GET", "/api/admin/orders")).json();
    assert.equal(list.data.orders.find((o) => o.id === order.id).shipping_status, "PROCESSING");
    // audit row
    const hist = await one("SELECT actor_id, reason, source, source_key FROM order_status_history WHERE order_id=$1 AND status='PROCESSING'", [order.id]);
    assert.equal(hist.actor_id, fx.adminId);
    assert.equal(hist.reason, "Packing started by admin");
    // no courier, AWB or payment change
    assert.equal((await one("SELECT COUNT(*)::int n FROM order_shipments WHERE order_id=$1", [order.id])).n, 0);
    const pay = await one("SELECT status, amount FROM payments WHERE order_id=$1", [order.id]);
    assert.equal(pay.status, "CAPTURED");
    assert.equal(Number(pay.amount), 500);
    assert.equal((await one("SELECT payment_status, total_amount FROM orders WHERE id=$1", [order.id])).payment_status, "PAID");
  });

  test("exactly one Order Processing email event, sent through the shared transport", async () => {
    const order = await makeOrder();
    assert.equal((await process_(order)).status, 200);
    assert.equal((await process_(order)).status, 409);
    assert.deepEqual(await emails(order), [{ template_key: "ORDER_PROCESSING", status: "PENDING" }]);
    await drain();
    assert.equal(transport.captured.filter((m) => m.to === email && m.html.includes(order.order_number)).length, 1);
  });

  test("duplicate request is refused, not silently reported as success", async () => {
    const order = await makeOrder();
    await process_(order);
    const again = await process_(order, "Second click reason");
    assert.equal(again.status, 409);
    assert.match((await again.json()).message, /already/i);
    assert.equal((await one("SELECT COUNT(*)::int n FROM order_status_history WHERE order_id=$1 AND status='PROCESSING'", [order.id])).n, 1);
  });

  test("concurrent requests create one transition and one email event", async () => {
    const order = await makeOrder();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => process_(order, `Concurrent reason ${i}`)));
    const codes = results.map((r) => r.status).sort();
    assert.deepEqual(codes, [200, 409, 409, 409, 409, 409]);
    assert.equal((await one("SELECT COUNT(*)::int n FROM order_status_history WHERE order_id=$1 AND status='PROCESSING'", [order.id])).n, 1);
    assert.equal((await emails(order)).length, 1);
  });

  test("ineligible orders and invalid input are rejected", async () => {
    for (const [shipping, payment] of [["CANCELLED", "PAID"], ["CANCELLED", "REFUNDED"], ["PENDING", "PENDING"], ["SHIPPED", "PAID"], ["DELIVERED", "PAID"], ["CONFIRMED", "PENDING"], ["CONFIRMED", "REFUNDED"]]) {
      const order = await makeOrder({ shipping, payment });
      assert.equal((await process_(order)).status, 409, `${shipping}/${payment}`);
      assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, shipping);
      assert.deepEqual(await emails(order), []);
    }
    const order = await makeOrder();
    assert.equal((await process_(order, "abc")).status, 400);
    assert.equal((await process_(order, "x".repeat(501))).status, 400);
    assert.equal((await call("PATCH", `/api/admin/orders/${order.id}/status`, { body: { shipping_status: "REFUNDED", reason: "valid reason" } })).status, 400);
    assert.equal((await call("PATCH", `/api/admin/orders/${order.id}/status`, { body: { shipping_status: "PENDING", reason: "valid reason" } })).status, 400);
    assert.equal((await call("PATCH", `/api/admin/orders/11111111-1111-4111-8111-111111111111/status`, { body: { shipping_status: "PROCESSING", reason: "valid reason" } })).status, 404);
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "CONFIRMED");
  });

  test("a locked order (shipment exists) cannot be processed", async () => {
    const order = await makeOrder();
    await pool.query(
      `INSERT INTO order_shipments (order_id, provider, carrier_service, service_name, external_order_reference, shipment_reference, awb, creation_status, request_fingerprint)
       VALUES ($1,'DTDC','DTDC_STANDARD','DTDC Standard',$2,$2,$2,'CREATED','fp')`,
      [order.id, `D${sfx}`],
    );
    assert.equal((await process_(order)).status, 409);
  });

  test("unauthenticated and customer requests are refused", async () => {
    const order = await makeOrder();
    assert.equal((await process_(order, "Packing started", "")).status, 401);
    const customer = `sgs_admin_token=${jwt.sign({ sub: fx.userId, type: "customer" }, env.jwtSecret)}`;
    assert.ok([401, 403].includes((await process_(order, "Packing started", customer)).status));
    const inactive = await one("INSERT INTO admins (name, email, password_hash, status) VALUES ('Off',$1,'x','suspended') RETURNING id, role", [`off-${sfx}@example.test`]).catch(() => null);
    if (inactive) {
      const cookie = `sgs_admin_token=${jwt.sign({ sub: inactive.id, type: "admin", role: inactive.role }, env.jwtSecret)}`;
      assert.equal((await process_(order, "Packing started", cookie)).status, 403);
    }
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "CONFIRMED");
  });

  test("email failure never rolls back the status change; the email is retried later", async () => {
    const order = await makeOrder();
    transport.setTransportForTests(async () => { throw Object.assign(new Error("auth"), { code: "EAUTH" }); });
    assert.equal((await process_(order)).status, 200);
    await drain();
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id=$1", [order.id])).shipping_status, "PROCESSING");
    const row = await one("SELECT status, last_error FROM email_notifications WHERE order_id=$1", [order.id]);
    assert.equal(row.status, "FAILED");
    assert.match(row.last_error, /EAUTH/);
  });
}
