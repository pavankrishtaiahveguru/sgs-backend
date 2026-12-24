// Database-backed tests for Return & Exchange. Scratch/test DB only (see
// carrierWorkflow.db.test.js for the safety rules). Razorpay is a fake gateway;
// no real payment or courier call can happen.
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
  test("return/exchange database tests", { skip: problem }, () => {});
} else {
  register();
}

function register() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) process.env.DATABASE_SSL = "false";
  process.env.JWT_SECRET = process.env.JWT_SECRET || "x".repeat(40);

  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const svc = require("../../src/services/returnService");
  const orderService = require("../../src/services/orderService");

  const sfx = randomBytes(4).toString("hex");
  // The three phone numbers differ in their final digit by construction, so the
  // buyer, the other customer and the guest can never collide with each other
  // (the previous "replace the last digit" scheme collided in 1 run out of 10).
  const mobileBase = `9${String(parseInt(sfx, 16) % 1e8).padStart(8, "0")}`;
  const mobile = `${mobileBase}0`;
  const otherMobile = `${mobileBase}5`;
  const guestMobile = `${mobileBase}7`;
  const email = `ret-${sfx}@example.test`;
  let refundSeq = 0;
  const fx = {};
  const admin = {};
  const one = async (sql, v = []) => (await pool.query(sql, v)).rows[0];

  function fakeGateway() {
    const g = { calls: [], refunds: [], mode: "ok", nextStatus: "processed" };
    g.payments = {
      refund: async (paymentId, params) => {
        g.calls.push({ paymentId, params });
        if (g.mode === "reject") throw Object.assign(new Error("bad"), { statusCode: 400 });
        if (g.mode === "timeout") {
          g.refunds.push({ id: `rfnd_${sfx}_${++refundSeq}`, notes: params.notes, status: "processed", amount: params.amount });
          throw Object.assign(new Error("timeout"), { statusCode: 504 });
        }
        const r = { id: `rfnd_${sfx}_${++refundSeq}`, notes: params.notes, status: g.nextStatus, amount: params.amount };
        g.refunds.push(r);
        return r;
      },
      fetchMultipleRefund: async () => ({ items: g.refunds }),
    };
    g.refundsApi = { fetch: async (id) => g.refunds.find((r) => r.id === id) };
    return g;
  }
  let gw;
  function installGateway() {
    gw = fakeGateway();
    const api = { payments: gw.payments, refunds: gw.refundsApi };
    svc.setGateway(api);
    return gw;
  }

  async function makeOrder({ qty = 3, price = 500, paymentStatus = "PAID", shipping = "DELIVERED", deliveredDaysAgo = 1, userId = fx.userId, guest = false, method = "card", captured = true }) {
    const total = qty * price;
    const order = await one(
      `INSERT INTO orders (user_id, guest_name, guest_mobile, is_guest_order, subtotal, total_amount,
         payment_status, shipping_status, shipping_address)
       VALUES ($1,$2,$3,$4,$5,$5,$6,$7,'{"recipient_name":"T"}') RETURNING id, order_number`,
      [guest ? null : userId, guest ? "Guest" : null, guest ? guestMobile : null, guest, total, paymentStatus, shipping],
    );
    const item = await one(
      `INSERT INTO order_items (order_id, product_id, variant_id, product_name, variant_name, sku, unit_price, quantity, line_total)
       VALUES ($1,$2,$3,'Item','A','SKU',$4,$5,$6) RETURNING id`,
      [order.id, fx.productId, fx.varA, price, qty, total],
    );
    if (shipping === "DELIVERED") {
      await pool.query(
        `INSERT INTO order_status_history (order_id, status, source, description, event_timestamp)
         VALUES ($1,'DELIVERED','ADMIN','Delivered', NOW() - ($2 || ' days')::interval)`,
        [order.id, String(deliveredDaysAgo)],
      );
    }
    const pay = await one(
      `INSERT INTO payments (order_id, razorpay_order_id, razorpay_payment_id, amount, status, method,
         gateway_amount_paise, gateway_currency)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'INR') RETURNING id`,
      [order.id, `order_${randomBytes(6).toString("hex")}`, captured ? `pay_${randomBytes(6).toString("hex")}` : null, total, captured ? "CAPTURED" : "FAILED", method, total * 100],
    );
    return { ...order, itemId: item.id, paymentId: pay.id };
  }

  async function publishPolicy(extra = {}) {
    return svc.savePolicy(
      { is_published: true, policy_text: "Test policy text", return_window_days: null, exchange_window_days: null,
        refund_includes_shipping: null, reverse_shipping_payer: null, exchange_price_difference_mode: null, excluded_notes: "", ...extra },
      admin.id,
    );
  }

  async function submitReturn(order, items, type = "RETURN", extra = {}) {
    const lookup = await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile });
    return svc.submitRequest(lookup.token, { type, reason_code: "DAMAGED", comments: "", items, ...extra });
  }

  // Drives a request to REFUND_PENDING.
  async function toRefundPending(order, qty = 3) {
    const req = await submitReturn(order, [{ order_item_id: order.itemId, quantity: qty }]);
    await svc.approve(req.id, admin);
    await svc.arrangeShipment(req.id, admin, { carrier: "RAPIDO", instructions: "local" });
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED", notes: "ok" });
    // A customer return can only be refunded once its real transport charge is recorded.
    await svc.recordTransportCharge(req.id, admin, 0, "test: courier charge waived for this fixture");
    return req;
  }

  test.before(async () => {
    admin.id = (await one("INSERT INTO admins (name, email, password_hash) VALUES ('A',$1,'x') RETURNING id", [`adm-${sfx}@example.test`])).id;
    fx.userId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Buyer',$1,$2) RETURNING id", [email, mobile])).id;
    fx.otherUserId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Other',$1,$2) RETURNING id", [`o-${email}`, otherMobile])).id;
    const cat = await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`C ${sfx}`, `c-${sfx}`]);
    fx.productId = (await one("INSERT INTO products (name, slug, sku, category_id, price, stock, active) VALUES ($1,$2,$3,$4,500,10,TRUE) RETURNING id", [`P ${sfx}`, `p-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), cat.id])).id;
    const variant = async (name, price, stock) =>
      (await one("INSERT INTO product_variants (product_id, variant_name, price, stock) VALUES ($1,$2,$3,$4) RETURNING id", [fx.productId, name, price, stock])).id;
    fx.varA = await variant("A", 500, 5);
    fx.varB = await variant("B", 500, 5);
    fx.varC = await variant("C", 600, 5);
    fx.varD = await variant("D", 500, 0);
    installGateway();
  });

  // Removes everything this file created, children first, so repeated or
  // parallel runs leave no users, orders or catalogue rows behind. Scoped to
  // this run's own users, guest number, product and admin.
  async function cleanup() {
    const ids = (sql, v) => pool.query(sql, v).then((r) => r.rows.map((row) => row.id));
    const orderIds = await ids(
      `SELECT id FROM orders WHERE user_id = ANY($1) OR guest_mobile = $2
          OR id IN (SELECT order_id FROM order_items WHERE product_id = $3)`,
      [[fx.userId, fx.otherUserId].filter(Boolean), guestMobile, fx.productId ?? null],
    );
    const requestIds = await ids(
      "SELECT id FROM return_requests WHERE order_id = ANY($1) OR user_id = ANY($2)",
      [orderIds, [fx.userId, fx.otherUserId].filter(Boolean)],
    );
    const tx = await pool.connect();
    const run = (sql, v) => tx.query(sql, v);
    try {
    await run("BEGIN");
    await run("UPDATE orders SET exchange_request_id = NULL WHERE id = ANY($1)", [orderIds]);
    await run("DELETE FROM return_refunds WHERE request_id = ANY($1)", [requestIds]);
    await run("DELETE FROM return_requests WHERE id = ANY($1)", [requestIds]);
    for (const table of [
      "inventory_reservations", "order_items", "payments", "order_status_history",
      "order_shipments", "shipment_tracking_events", "coupon_usage",
      "email_notifications",
    ]) {
      await run(`DELETE FROM ${table} WHERE order_id = ANY($1)`, [orderIds]);
    }
    await run("DELETE FROM orders WHERE id = ANY($1)", [orderIds]);
    if (fx.productId) {
      await run("DELETE FROM inventory_transactions WHERE product_id = $1", [fx.productId]);
      await run("DELETE FROM inventory WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id = $1)", [fx.productId]);
      await run("DELETE FROM products WHERE id = $1", [fx.productId]);
    }
    await run("DELETE FROM categories WHERE slug = $1", [`c-${sfx}`]);
    await run("DELETE FROM users WHERE id = ANY($1)", [[fx.userId, fx.otherUserId].filter(Boolean)]);
    await run("DELETE FROM admins WHERE id = $1", [admin.id ?? null]);
    await run("COMMIT");
    } catch (error) {
      await run("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
  }

  test.after(async () => {
    try {
      await cleanup();
    } finally {
      await pool.end();
    }
  });

  test("lookup verifies ownership without leaking existence", async () => {
    const order = await makeOrder({});
    const byPhone = await svc.lookupOrder({ orderNumber: order.order_number, contact: `+91 ${mobile.slice(0, 5)}-${mobile.slice(5)}` });
    assert.ok(byPhone.token);
    assert.equal(byPhone.order.order_number, order.order_number);
    assert.equal(JSON.stringify(byPhone).includes(mobile), false);
    const byEmail = await svc.lookupOrder({ orderNumber: order.order_number.replace("SGS-", ""), contact: email.toUpperCase() });
    assert.ok(byEmail.token);
    const wrong = await svc.lookupOrder({ orderNumber: order.order_number, contact: "9999999999" }).catch((e) => e);
    const missing = await svc.lookupOrder({ orderNumber: "SGS-999999999", contact: mobile }).catch((e) => e);
    assert.equal(wrong.statusCode, 404);
    assert.equal(wrong.message, missing.message);
    assert.equal(missing.statusCode, 404);
    const bad = await svc.lookupOrder({ orderNumber: "x", contact: "1" }).catch((e) => e);
    assert.equal(bad.statusCode, 400);
    const guest = await makeOrder({ guest: true });
    const g = await svc.lookupOrder({ orderNumber: guest.order_number, contact: guestMobile });
    assert.ok(g.token);
    await assert.rejects(svc.getOrderByToken("not-a-token"), { statusCode: 401 });
  });

  test("requests are blocked until a policy is published", async () => {
    // The published policy is shared by every DB test file running in parallel, so it
    // is never unpublished here; the rule is checked on the pure eligibility function
    // that both lookup and submit use.
    const order = await makeOrder({});
    const summary = { payment_status: "PAID", shipping_status: "DELIVERED", delivered_at: new Date(), db_now: new Date() };
    const blocked = svc.eligibility(summary, null);
    assert.equal(blocked.eligible, false);
    assert.equal(blocked.reason, "POLICY_NOT_PUBLISHED");
    assert.equal((await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile })).eligibility.eligible, true);
  });

  test("ineligible orders and closed windows are refused", async () => {
    await publishPolicy({ return_window_days: 3, exchange_window_days: 3 });
    const undelivered = await makeOrder({ shipping: "SHIPPED" });
    assert.equal((await svc.lookupOrder({ orderNumber: undelivered.order_number, contact: mobile })).eligibility.reason, "NOT_DELIVERED");
    const unpaid = await makeOrder({ paymentStatus: "PENDING" });
    assert.equal((await svc.lookupOrder({ orderNumber: unpaid.order_number, contact: mobile })).eligibility.reason, "NOT_PAID");
    const old = await makeOrder({ deliveredDaysAgo: 10 });
    assert.equal((await svc.lookupOrder({ orderNumber: old.order_number, contact: mobile })).eligibility.reason, "WINDOW_CLOSED");
    const fresh = await makeOrder({ deliveredDaysAgo: 1 });
    assert.equal((await svc.lookupOrder({ orderNumber: fresh.order_number, contact: mobile })).eligibility.eligible, true);
    await publishPolicy();
  });

  test("partial returns never allow the same quantity twice", async () => {
    const order = await makeOrder({ qty: 3 });
    const first = await submitReturn(order, [{ order_item_id: order.itemId, quantity: 1 }]);
    assert.match(first.reference, /^SGS-RET-\d{6,}$/);
    assert.equal(first.status, "REQUESTED");
    const view = await svc.getOrderByToken((await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile })).token);
    assert.equal(view.items[0].eligible_quantity, 2);
    await submitReturn(order, [{ order_item_id: order.itemId, quantity: 2 }]);
    await assert.rejects(submitReturn(order, [{ order_item_id: order.itemId, quantity: 1 }]), { statusCode: 409 });
    // concurrency: only one of two parallel claims on the last unit may win
    const order2 = await makeOrder({ qty: 1 });
    const results = await Promise.allSettled([
      submitReturn(order2, [{ order_item_id: order2.itemId, quantity: 1 }]),
      submitReturn(order2, [{ order_item_id: order2.itemId, quantity: 1 }]),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    // the database itself rejects over-claiming
    const req = await one("SELECT id FROM return_requests WHERE order_id = $1", [order2.id]);
    await assert.rejects(
      pool.query("INSERT INTO return_request_items (request_id, order_item_id, quantity, unit_price) VALUES ($1,$2,1,500)", [req.id, order2.itemId]),
    );
    // foreign order item is rejected
    const order3 = await makeOrder({ qty: 1 });
    await assert.rejects(submitReturn(order3, [{ order_item_id: order.itemId, quantity: 1 }]), { statusCode: 400 });
  });

  test("a rejected request frees its quantity", async () => {
    const order = await makeOrder({ qty: 1 });
    const req = await submitReturn(order, [{ order_item_id: order.itemId, quantity: 1 }]);
    await assert.rejects(svc.reject(req.id, admin, "  "), { statusCode: 400 });
    const rejected = await svc.reject(req.id, admin, "Not covered");
    assert.equal(rejected.status, "REJECTED");
    await submitReturn(order, [{ order_item_id: order.itemId, quantity: 1 }]);
  });

  test("exchange requests carry the original items only (no substitute selection)", async () => {
    const order = await makeOrder({ qty: 2 });
    const ex = await submitReturn(order, [{ order_item_id: order.itemId, quantity: 2, replacement_variant_id: fx.varB }], "EXCHANGE");
    assert.match(ex.reference, /^SGS-EXC-\d{6,}$/);
    assert.equal(ex.items[0].quantity, 2);
    const row = await one("SELECT replacement_variant_id FROM return_request_items WHERE request_id=$1", [ex.id]);
    assert.equal(row.replacement_variant_id, null); // a client-supplied substitute is never stored
    const lookup = await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile });
    assert.equal(JSON.stringify(lookup).includes("replacement_options"), false);
  });

  test("admin state machine blocks invalid transitions and records history", async () => {
    const order = await makeOrder({ qty: 1 });
    const req = await submitReturn(order, [{ order_item_id: order.itemId, quantity: 1 }]);
    await assert.rejects(svc.confirmReceipt(req.id, admin), { statusCode: 409 });
    await assert.rejects(svc.inspect(req.id, admin, { outcome: "APPROVED" }), { statusCode: 409 });
    await assert.rejects(svc.closeRequest(req.id, admin), { statusCode: 409 });
    await svc.approve(req.id, admin, "Approved");
    await assert.rejects(svc.approve(req.id, admin), { statusCode: 409 });
    const arranged = await svc.arrangeShipment(req.id, admin, { carrier: "DTDC", tracking_number: `TRK${sfx}` });
    assert.equal(arranged.status, "RETURN_PICKUP_PENDING");
    await assert.rejects(svc.arrangeShipment(req.id, admin, { carrier: "DTDC" }), { statusCode: 409 });
    const other = await makeOrder({ qty: 1 });
    const req2 = await submitReturn(other, [{ order_item_id: other.itemId, quantity: 1 }]);
    await svc.approve(req2.id, admin);
    await assert.rejects(svc.arrangeShipment(req2.id, admin, { carrier: "DTDC", tracking_number: `TRK${sfx}` }), { statusCode: 409 });
    await svc.updateShipment(req.id, admin, "PICKED_UP");
    await svc.updateShipment(req.id, admin, "IN_TRANSIT");
    const detail = await svc.confirmReceipt(req.id, admin);
    assert.equal(detail.status, "INSPECTION_PENDING");
    const inspected = await svc.inspect(req.id, admin, { outcome: "REJECTED", notes: "Used" });
    assert.equal(inspected.status, "INSPECTION_REJECTED");
    const closed = await svc.closeRequest(req.id, admin);
    assert.equal(closed.status, "CLOSED");
    assert.ok(closed.history.every((h) => h.event_type));
    assert.ok(closed.history.filter((h) => h.actor_type === "ADMIN").every((h) => h.actor_id === admin.id));
    assert.deepEqual(closed.allowed_next, []);
    // customer view hides internal events
    const mine = await svc.getMine(fx.userId, req.id);
    assert.equal(mine.history.some((h) => h.to_status === "INSPECTION_PENDING"), false);
    assert.equal(JSON.stringify(mine).includes("actor"), false);
  });

  test("Rapido manual return path works end to end without a courier API", async () => {
    const order = await makeOrder({ qty: 1 });
    const req = await toRefundPending(order, 1);
    const detail = await svc.adminDetail(req.id);
    assert.equal(detail.status, "REFUND_PENDING");
    assert.equal(detail.return_shipment.carrier, "RAPIDO");
    assert.ok(detail.history.some((h) => h.event_type === "RETURN_SHIPMENT_ARRANGED"));
  });

  test("customers only see their own requests", async () => {
    const order = await makeOrder({ qty: 1 });
    const req = await submitReturn(order, [{ order_item_id: order.itemId, quantity: 1 }]);
    await assert.rejects(svc.getMine(fx.otherUserId, req.id), { statusCode: 404 });
    assert.deepEqual(await svc.listMine(fx.otherUserId), []);
    assert.ok((await svc.listMine(fx.userId)).some((r) => r.id === req.id));
  });

  test("refund: full, then processed only after Razorpay confirms", async () => {
    installGateway();
    const order = await makeOrder({ qty: 2 });
    const req = await toRefundPending(order, 2);
    gw.nextStatus = "pending";
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: false }), { statusCode: 400 });
    const detail = await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls.length, 1);
    assert.equal(gw.calls[0].params.amount, 100000);
    assert.equal(detail.status, "REFUND_PROCESSING"); // accepted is NOT refunded
    assert.equal(detail.refunds[0].status, "PROCESSING");
    // webhook with a bad signature is refused; good one completes it
    const secret = "whsec_test";
    env.razorpayWebhookSecret = secret;
    const body = Buffer.from(JSON.stringify({ id: "evt_1", event: "refund.processed", payload: { refund: { entity: { id: gw.refunds[0].id, notes: gw.refunds[0].notes } } } }));
    await assert.rejects(orderService.handleWebhook(body, "bad"), { statusCode: 400 });
    await orderService.handleWebhook(body, createHmac("sha256", secret).update(body).digest("hex"));
    const after = await svc.adminDetail(req.id);
    assert.equal(after.status, "REFUNDED");
    assert.equal((await one("SELECT payment_status FROM orders WHERE id=$1", [order.id])).payment_status, "REFUNDED");
    await orderService.handleWebhook(body, createHmac("sha256", secret).update(body).digest("hex"));
    assert.equal((await svc.adminDetail(req.id)).status, "REFUNDED");
    assert.equal(gw.calls.length, 1);
  });

  test("refund: immediate processed status, partial refunds and over-amount", async () => {
    installGateway();
    const order = await makeOrder({ qty: 3 });
    const req = await toRefundPending(order, 1); // 1 unit => 500
    const done = await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(done.status, "REFUNDED");
    assert.equal(done.refunded_paise, 50000);
    assert.equal((await one("SELECT payment_status FROM orders WHERE id=$1", [order.id])).payment_status, "PARTIALLY_REFUNDED");
    // second partial request for the remaining 2 units, asking for too much
    const second = await submitReturn(order, [{ order_item_id: order.itemId, quantity: 2 }]);
    await svc.approve(second.id, admin);
    await svc.confirmReceipt(second.id, admin);
    await svc.inspect(second.id, admin, { outcome: "APPROVED" });
    await svc.recordTransportCharge(second.id, admin, 0, "test: courier charge waived for this fixture");
    await assert.rejects(svc.initiateRefund(second.id, admin, { confirm: true, amount_paise: 100001 }), { statusCode: 400 }); // must equal the calculated amount
    assert.equal(gw.calls.length, 1);
    const full = await svc.initiateRefund(second.id, admin, { confirm: true });
    assert.equal(full.status, "REFUNDED");
    assert.equal((await one("SELECT payment_status FROM orders WHERE id=$1", [order.id])).payment_status, "REFUNDED");
    // payment now fully refunded: the database also refuses more
    await assert.rejects(
      pool.query("INSERT INTO return_refunds (request_id, payment_id, razorpay_payment_id, amount_paise, idempotency_key) VALUES ($1,$2,'p',1,$3)", [second.id, order.paymentId, `k-${sfx}`]),
    );
  });

  test("refund: duplicate clicks create one gateway call", async () => {
    installGateway();
    const order = await makeOrder({ qty: 1 });
    const req = await toRefundPending(order, 1);
    const results = await Promise.allSettled([
      svc.initiateRefund(req.id, admin, { confirm: true }),
      svc.initiateRefund(req.id, admin, { confirm: true }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(gw.calls.length, 1);
    assert.equal(await one("SELECT COUNT(*)::int n FROM return_refunds WHERE request_id=$1", [req.id]).then((r) => r.n), 1);
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 409 });
  });

  test("refund: refused for uncaptured, failed and cash-on-delivery payments", async () => {
    installGateway();
    const unpaid = await makeOrder({ qty: 1, captured: false });
    const r1 = await toRefundPending(unpaid, 1);
    await assert.rejects(svc.initiateRefund(r1.id, admin, { confirm: true }), { statusCode: 409 });
    const cod = await makeOrder({ qty: 1, method: "cod" });
    const r2 = await toRefundPending(cod, 1);
    await assert.rejects(svc.initiateRefund(r2.id, admin, { confirm: true }), { statusCode: 409 });
    assert.equal(gw.calls.length, 0);
    assert.equal((await svc.adminDetail(r2.id)).status, "REFUND_PENDING");
  });

  test("refund: Razorpay rejection returns to REFUND_PENDING and can be retried", async () => {
    installGateway();
    gw.mode = "reject";
    const order = await makeOrder({ qty: 1 });
    const req = await toRefundPending(order, 1);
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 502 });
    let detail = await svc.adminDetail(req.id);
    assert.equal(detail.status, "REFUND_PENDING");
    assert.equal(detail.refunds[0].status, "FAILED");
    gw.mode = "ok";
    detail = await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(detail.status, "REFUNDED");
    assert.equal(detail.refunds.length, 2);
  });

  test("refund: unknown outcome blocks retry until reconciled", async () => {
    installGateway();
    gw.mode = "timeout";
    const order = await makeOrder({ qty: 1 });
    const req = await toRefundPending(order, 1);
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 504 });
    let detail = await svc.adminDetail(req.id);
    assert.equal(detail.status, "REFUND_PROCESSING");
    assert.equal(detail.refunds[0].status, "UNKNOWN");
    gw.mode = "ok";
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 409 });
    assert.equal(gw.calls.length, 1);
    detail = await svc.reconcileRefund(req.id, admin); // gateway did create it
    assert.equal(detail.status, "REFUNDED");
    assert.equal(detail.refunds[0].razorpay_refund_id, gw.refunds[0].id);
  });

  test("refund: reconcile with no matching refund allows a safe retry", async () => {
    installGateway();
    gw.mode = "timeout";
    const order = await makeOrder({ qty: 1 });
    const req = await toRefundPending(order, 1);
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 504 });
    gw.refunds.length = 0; // gateway never created it
    const detail = await svc.reconcileRefund(req.id, admin);
    assert.equal(detail.status, "REFUND_PENDING");
    gw.mode = "ok";
    assert.equal((await svc.initiateRefund(req.id, admin, { confirm: true })).status, "REFUNDED");
  });

  test("refund: failed webhook returns request to REFUND_PENDING", async () => {
    installGateway();
    gw.nextStatus = "pending";
    const order = await makeOrder({ qty: 1 });
    const req = await toRefundPending(order, 1);
    await svc.initiateRefund(req.id, admin, { confirm: true });
    await svc.handleRefundWebhook({ event: "refund.failed", payload: { refund: { entity: { id: gw.refunds[0].id } } } });
    const detail = await svc.adminDetail(req.id);
    assert.equal(detail.status, "REFUND_PENDING");
    assert.equal(detail.refunds[0].status, "FAILED");
    assert.deepEqual(await svc.handleRefundWebhook({ event: "refund.processed", payload: { refund: { entity: { id: "unknown_x" } } } }), { handled: false });
  });

  test("exchange completes the inspection path without any refund", async () => {
    const order = await makeOrder({ qty: 1 });
    const req = await submitReturn(order, [{ order_item_id: order.itemId, quantity: 1, replacement_variant_id: fx.varB }], "EXCHANGE");
    await svc.approve(req.id, admin);
    await svc.confirmReceipt(req.id, admin);
    const detail = await svc.inspect(req.id, admin, { outcome: "APPROVED" });
    assert.equal(detail.status, "EXCHANGE_REPLACEMENT_PENDING");
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 409 });
  });

  test("simple form: verified server-side, attaches eligible items, blocks duplicates", async () => {
    const order = await makeOrder({ qty: 2 });
    await assert.rejects(svc.submitSimpleRequest({ orderNumber: order.order_number, contact: "9999999999", type: "RETURN" }), { statusCode: 404 });
    await assert.rejects(svc.submitSimpleRequest({ orderNumber: order.order_number, contact: mobile, type: "SWAP" }), { statusCode: 400 });
    const req = await svc.submitSimpleRequest({ orderNumber: order.order_number, contact: email, type: "RETURN" });
    assert.match(req.reference, /^SGS-RET-/);
    assert.equal(req.status, "REQUESTED");
    assert.equal(req.items[0].quantity, 2);
    const stored = await one("SELECT user_id, order_id, policy_id FROM return_requests WHERE id=$1", [req.id]);
    assert.equal(stored.user_id, fx.userId);
    assert.equal(stored.order_id, order.id);
    assert.ok(stored.policy_id);
    assert.ok((await svc.adminDetail(req.id)).history.some((h) => h.event_type === "SUBMITTED"));
    await assert.rejects(svc.submitSimpleRequest({ orderNumber: order.order_number, contact: mobile, type: "RETURN" }), { statusCode: 409 });
    await assert.rejects(svc.submitSimpleRequest({ orderNumber: order.order_number, contact: mobile, type: "EXCHANGE" }), { statusCode: 409 }); // quantity already claimed
    const other = await makeOrder({ qty: 1 });
    const ex = await svc.submitSimpleRequest({ orderNumber: other.order_number, contact: mobile, type: "EXCHANGE" });
    assert.match(ex.reference, /^SGS-EXC-/);
    await svc.reject(req.id, admin, "No");
    await svc.submitSimpleRequest({ orderNumber: order.order_number, contact: mobile, type: "RETURN" }); // allowed after rejection
    const undelivered = await makeOrder({ shipping: "SHIPPED" });
    await assert.rejects(svc.submitSimpleRequest({ orderNumber: undelivered.order_number, contact: mobile, type: "RETURN" }), { statusCode: 409 });
    const guest = await makeOrder({ guest: true });
    const g = await svc.submitSimpleRequest({ orderNumber: guest.order_number, contact: guestMobile, type: "RETURN" });
    assert.equal((await one("SELECT user_id FROM return_requests WHERE id=$1", [g.id])).user_id, null);
    // (the no-policy case is covered by the pure eligibility check in "requests are blocked until a policy is published")
  });

  // ---- exchange = same product / same variant / same quantity ----
  const setStock = (variantId, stock) => pool.query("UPDATE product_variants SET stock=$2, active=TRUE WHERE id=$1", [variantId, stock]);
  const stockOf = async (variantId) => Number((await one("SELECT stock FROM product_variants WHERE id=$1", [variantId])).stock);
  async function approvedExchange({ qty = 2, rapido = true } = {}) {
    const order = await makeOrder({ qty });
    if (rapido) {
      await pool.query("UPDATE orders SET shipping_carrier='RAPIDO', shipping_service='RAPIDO_LOCAL', shipping_service_name='Local Kamareddy Delivery', delivery_method='LOCAL_MANUAL' WHERE id=$1", [order.id]);
    }
    const req = await svc.submitSimpleRequest({ orderNumber: order.order_number, contact: mobile, type: "EXCHANGE" });
    await svc.approve(req.id, admin);
    await svc.arrangeShipment(req.id, admin, { carrier: "RAPIDO" });
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED", notes: "ok" });
    return { order, req };
  }

  test("exchange: admin sees original items, image, ordered and exchange quantity", async () => {
    await pool.query("INSERT INTO product_images (product_id, image_url, is_primary) VALUES ($1,'/uploads/products/x.jpg',TRUE)", [fx.productId]);
    const order = await makeOrder({ qty: 3 });
    const req = await svc.submitSimpleRequest({ orderNumber: order.order_number, contact: mobile, type: "EXCHANGE" });
    const detail = await svc.adminDetail(req.id);
    assert.equal(detail.status, "REQUESTED");
    assert.equal(detail.items[0].quantity, 3);
    assert.equal(detail.items[0].ordered_quantity, 3);
    assert.equal(detail.items[0].variant_name, "A");
    assert.equal(detail.items[0].variant_id, fx.varA);
    assert.equal(detail.items[0].image_url, "/uploads/products/x.jpg");
    assert.ok(detail.customer_phone && detail.reference && detail.requested_at && detail.order_number);
  });

  test("exchange: same product, variant and quantity; stock deducted once; no payment or refund", async () => {
    installGateway();
    await setStock(fx.varA, 10);
    const { order, req } = await approvedExchange({ qty: 2 });
    const originalBefore = JSON.stringify(await one("SELECT * FROM orders WHERE id=$1", [order.id]));
    const paymentsBefore = JSON.stringify((await pool.query("SELECT * FROM payments WHERE order_id=$1 ORDER BY id", [order.id])).rows);
    const stockBefore = await stockOf(fx.varA);
    const detail = await svc.createReplacementOrder(req.id, admin);
    assert.equal(detail.status, "REPLACEMENT_PROCESSING");
    const items = (await pool.query("SELECT product_id, variant_id, variant_name, quantity FROM order_items WHERE order_id=$1", [detail.replacement_order_id])).rows;
    assert.deepEqual(items, [{ product_id: fx.productId, variant_id: fx.varA, variant_name: "A", quantity: 2 }]);
    assert.equal(await stockOf(fx.varA), stockBefore - 2);
    // duplicates
    await assert.rejects(svc.createReplacementOrder(req.id, admin), { statusCode: 409 });
    assert.equal(await stockOf(fx.varA), stockBefore - 2);
    assert.equal(await one("SELECT COUNT(*)::int n FROM orders WHERE exchange_request_id=$1", [req.id]).then((r) => r.n), 1);
    // original untouched, no second payment, no refund
    assert.equal(JSON.stringify(await one("SELECT * FROM orders WHERE id=$1", [order.id])), originalBefore);
    assert.equal(JSON.stringify((await pool.query("SELECT * FROM payments WHERE order_id=$1 ORDER BY id", [order.id])).rows), paymentsBefore);
    const repl = await one("SELECT * FROM orders WHERE id=$1", [detail.replacement_order_id]);
    assert.equal(Number(repl.total_amount), 0);
    assert.equal(Number(repl.shipping_amount), 0);
    assert.equal(repl.exchange_request_id, req.id);
    assert.equal(repl.shipping_carrier, "RAPIDO");
    assert.equal(await one("SELECT COUNT(*)::int n FROM payments WHERE order_id=$1", [repl.id]).then((r) => r.n), 0);
    assert.equal(await one("SELECT COUNT(*)::int n FROM return_refunds WHERE request_id=$1", [req.id]).then((r) => r.n), 0);
    assert.equal(gw.calls.length, 0);
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 409 });
  });

  test("exchange: simultaneous replacement creation deducts stock once", async () => {
    await setStock(fx.varA, 10);
    const { req } = await approvedExchange({ qty: 1 });
    const before = await stockOf(fx.varA);
    const results = await Promise.allSettled([svc.createReplacementOrder(req.id, admin), svc.createReplacementOrder(req.id, admin)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(await stockOf(fx.varA), before - 1);
  });

  test("exchange: insufficient or unavailable exact variant keeps the exchange pending, never substitutes", async () => {
    const { req } = await approvedExchange({ qty: 2 });
    await setStock(fx.varA, 1);
    await assert.rejects(svc.createReplacementOrder(req.id, admin), (e) => e.statusCode === 409 && /no substitute/.test(e.message));
    let detail = await svc.adminDetail(req.id);
    assert.equal(detail.status, "EXCHANGE_REPLACEMENT_PENDING");
    assert.equal(detail.replacement_order_id, null);
    assert.equal(await stockOf(fx.varA), 1);
    assert.equal(await one("SELECT COUNT(*)::int n FROM orders WHERE exchange_request_id=$1", [req.id]).then((r) => r.n), 0);
    assert.ok(detail.history.some((h) => h.event_type === "REPLACEMENT_STOCK_UNAVAILABLE"));
    // variant no longer available
    await pool.query("UPDATE product_variants SET stock=10, active=FALSE WHERE id=$1", [fx.varA]);
    await assert.rejects(svc.createReplacementOrder(req.id, admin), { statusCode: 409 });
    assert.equal(await stockOf(fx.varA), 10);
    // other variants having stock changes nothing
    await setStock(fx.varB, 50);
    await assert.rejects(pool.query("SELECT 1").then(() => svc.createReplacementOrder(req.id, admin)), { statusCode: 409 });
    assert.equal(await stockOf(fx.varB), 50);
    // restored -> succeeds with the exact variant
    await setStock(fx.varA, 10);
    detail = await svc.createReplacementOrder(req.id, admin);
    const items = (await pool.query("SELECT variant_id FROM order_items WHERE order_id=$1", [detail.replacement_order_id])).rows;
    assert.deepEqual(items.map((i) => i.variant_id), [fx.varA]);
  });

  test("exchange: replacement tracked separately, failed dispatch/delivery, completion only after delivery", async () => {
    const orderRepository = require("../../src/repositories/orderRepository");
    const orderTrackingRepository = require("../../src/repositories/orderTrackingRepository");
    await setStock(fx.varA, 10);
    const { order, req } = await approvedExchange({ qty: 1 });
    const originalHistory = await one("SELECT COUNT(*)::int n FROM order_status_history WHERE order_id=$1", [order.id]).then((r) => r.n);
    let detail = await svc.createReplacementOrder(req.id, admin);
    const rid = detail.replacement_order_id;
    await assert.rejects(svc.completeExchange(req.id, admin), { statusCode: 409 });
    await assert.rejects(svc.markDispatchFailed(req.id, admin, " "), { statusCode: 400 });
    await orderRepository.markOrderProcessing(rid, admin.id, "prepare");
    assert.equal((await svc.syncReplacement(req.id, admin)).status, "REPLACEMENT_PROCESSING");
    await orderRepository.markRapidoLocalStatus(rid, admin.id, "SHIPPED", null);
    assert.equal((await svc.syncReplacement(req.id, admin)).status, "REPLACEMENT_SHIPPED");
    await orderRepository.markRapidoLocalStatus(rid, admin.id, "OUT_FOR_DELIVERY", null);
    await orderRepository.recordRapidoDeliveryFailed(rid, admin.id, "Customer unavailable");
    detail = await svc.markDispatchFailed(req.id, admin, "Delivery attempt failed");
    assert.equal(detail.status, "REPLACEMENT_DISPATCH_FAILED");
    detail = await svc.retryDispatch(req.id, admin, "Retrying tomorrow");
    assert.equal(detail.status, "REPLACEMENT_PROCESSING");
    await assert.rejects(svc.completeExchange(req.id, admin), { statusCode: 409 }); // not delivered yet
    await orderRepository.markRapidoLocalStatus(rid, admin.id, "DELIVERED", null);
    assert.equal((await svc.syncReplacement(req.id, admin)).status, "REPLACEMENT_SHIPPED");
    // replacement has its own six-stage timeline; the original is untouched
    const replTracking = await orderTrackingRepository.getTrackingDetails(rid);
    const statuses = replTracking.timeline.map((t) => t.status);
    assert.ok(["CONFIRMED", "PROCESSING", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].every((st) => statuses.includes(st)));
    assert.equal(await one("SELECT COUNT(*)::int n FROM order_status_history WHERE order_id=$1", [order.id]).then((r) => r.n), originalHistory);
    assert.equal((await svc.getMine(fx.userId, req.id)).replacement_order.shipping_status, "DELIVERED");
    detail = await svc.completeExchange(req.id, admin);
    assert.equal(detail.status, "EXCHANGE_COMPLETED");
    assert.ok(detail.history.filter((h) => ["REPLACEMENT_DISPATCH_FAILED", "REPLACEMENT_DISPATCH_RETRY", "EXCHANGE_COMPLETED"].includes(h.event_type)).every((h) => h.actor_id === admin.id && h.created_at));
  });

  test("return pickup failure is recorded, cancels the shipment and allows re-arranging", async () => {
    const order = await makeOrder({ qty: 1 });
    const req = await svc.submitSimpleRequest({ orderNumber: order.order_number, contact: mobile, type: "EXCHANGE" });
    await svc.approve(req.id, admin);
    await assert.rejects(svc.markPickupFailed(req.id, admin, "x"), { statusCode: 409 }); // nothing arranged yet
    await svc.arrangeShipment(req.id, admin, { carrier: "DTDC", tracking_number: `PF${sfx}` });
    await assert.rejects(svc.markPickupFailed(req.id, admin, ""), { statusCode: 400 });
    const failed = await svc.markPickupFailed(req.id, admin, "Courier could not reach customer");
    assert.equal(failed.status, "RETURN_PICKUP_FAILED");
    assert.equal(failed.return_shipment, null);
    const again = await svc.arrangeShipment(req.id, admin, { carrier: "DTDC", tracking_number: `PF2${sfx}` });
    assert.equal(again.status, "RETURN_PICKUP_PENDING");
    assert.ok(again.history.some((h) => h.event_type === "RETURN_PICKUP_FAILED" && h.actor_id === admin.id));
  });

  test("admin list, filters and counts", async () => {
    const all = await svc.adminList({ page: 1, limit: 100 });
    assert.ok(all.total > 5);
    const ex = await svc.adminList({ type: "EXCHANGE", page: 1, limit: 100 });
    assert.ok(ex.requests.length > 0 && ex.requests.every((r) => r.type === "EXCHANGE"));
    const byStatus = await svc.adminList({ status: "REFUNDED", page: 1, limit: 100 });
    assert.ok(byStatus.requests.every((r) => r.status === "REFUNDED"));
    const byCourier = await svc.adminList({ courier: "RAPIDO", page: 1, limit: 100 });
    assert.ok(byCourier.requests.length > 0);
    const search = await svc.adminList({ search: ex.requests[0].reference, page: 1, limit: 10 });
    assert.equal(search.requests.length, 1);
    const today = new Date().toISOString().slice(0, 10);
    assert.ok((await svc.adminList({ from: today, to: today, page: 1, limit: 5 })).total > 0);
    const stats = await svc.adminStats();
    assert.ok(stats.total >= all.total && stats.refund_completed > 0 && stats.pending >= 0);
  });

  test("HTTP: auth boundaries, validation, safe errors and lookup rate limit", async () => {
    const jwt = require("jsonwebtoken");
    const app = require("../../src/app");
    const server = await new Promise((resolve) => { const sv = app.listen(0, "127.0.0.1", () => resolve(sv)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, url, { body, cookie } = {}) =>
      fetch(base + url, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    try {
      // admin API: no auth, and a customer token, are both refused
      assert.equal((await call("GET", "/api/admin/returns")).status, 401);
      assert.equal((await call("POST", "/api/admin/returns/x/replacement", { body: {} })).status, 401);
      assert.equal((await call("POST", "/api/admin/returns/x/pickup-failed", { body: { note: "n" } })).status, 401);
      assert.equal((await call("POST", "/api/admin/returns/x/approve", { body: {} })).status, 401);
      const customerCookie = `sgs_auth_token=${jwt.sign({ sub: fx.userId, type: "customer" }, env.jwtSecret)}`;
      assert.ok([401, 403].includes((await call("GET", "/api/admin/returns", { cookie: customerCookie })).status));
      assert.ok([401, 403].includes((await call("POST", "/api/admin/returns/x/refund", { cookie: customerCookie, body: { confirm: true } })).status));
      // customer endpoints need a login and only return own requests
      assert.equal((await call("GET", "/api/customer/returns")).status, 401);
      const mine = await call("GET", "/api/customer/returns", { cookie: customerCookie });
      assert.equal(mine.status, 200);
      const text = JSON.stringify(await mine.json());
      assert.equal(text.includes("RAZORPAY"), false);
      assert.equal(text.includes("actor_id"), false);
      // policy is public, validation rejects junk, a client-supplied order id is not a credential
      assert.equal((await call("GET", "/api/returns/policy")).status, 200);
      assert.equal((await call("POST", "/api/returns/lookup", { body: { order_number: "", contact: "" } })).status, 400);
      assert.equal((await call("POST", "/api/returns/requests", { body: { token: "a".repeat(20), type: "RETURN", reason_code: "DAMAGED", items: [{ order_item_id: "11111111-1111-4111-8111-111111111111", quantity: 1 }] } })).status, 401);
      assert.equal((await call("GET", "/api/returns/order")).status, 401);
      // token for one order never exposes another order's data
      const a = await makeOrder({});
      const b = await makeOrder({ userId: fx.otherUserId });
      const lookupA = await (await call("POST", "/api/returns/lookup", { body: { order_number: a.order_number, contact: mobile } })).json();
      assert.equal(lookupA.data.order.order_number, a.order_number);
      const wrong = await call("POST", "/api/returns/lookup", { body: { order_number: b.order_number, contact: mobile } });
      assert.equal(wrong.status, 404);
      // lookup is rate limited (10 per window per client)
      let limited = false;
      for (let n = 0; n < 15 && !limited; n += 1) {
        limited = (await call("POST", "/api/returns/lookup", { body: { order_number: "SGS-100001", contact: "9000000000" } })).status === 429;
      }
      assert.equal(limited, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
