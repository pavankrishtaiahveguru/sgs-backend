// Database-backed tests for the Return / Exchange workflow upgrade: wrong or
// damaged claims (48-hour customer window), customer-initiated returns (24-hour
// admin SLA), refund calculation, timestamps and notifications. Scratch/test DB
// only; Razorpay is a fake gateway and the email transport is an in-memory
// capture, so no real refund, email or courier call can happen.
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
  test("return workflow database tests", { skip: problem }, () => {});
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
  const { env } = require("../../src/config/env");
  const svc = require("../../src/services/returnService");
  const notif = require("../../src/services/notificationService");
  const transport = require("../../src/services/emailTransport");
  const orderService = require("../../src/services/orderService");

  notif.setAutoProcessForTests(false);

  const sfx = randomBytes(4).toString("hex");
  const mobileBase = `8${String(parseInt(sfx, 16) % 1e8).padStart(8, "0")}`;
  const mobile = `${mobileBase}0`;
  const guestMobile = `${mobileBase}7`;
  const email = `wf-${sfx}@example.test`;
  const fx = {};
  const admin = {};
  const mine = [];
  let refundSeq = 0;
  const one = async (sql, v = []) => (await pool.query(sql, v)).rows[0];

  function installGateway() {
    const g = { calls: [], refunds: [], nextStatus: "processed", reject: false };
    g.payments = {
      refund: async (paymentId, params) => {
        g.calls.push({ paymentId, params });
        if (g.reject) throw Object.assign(new Error("bad"), { statusCode: 400 });
        const r = { id: `rfnd_${sfx}_${++refundSeq}`, notes: params.notes, status: g.nextStatus, amount: params.amount };
        g.refunds.push(r);
        return r;
      },
      fetchMultipleRefund: async () => ({ items: g.refunds }),
    };
    g.refundsApi = { fetch: async (id) => g.refunds.find((r) => r.id === id) };
    svc.setGateway({ payments: g.payments, refunds: g.refundsApi });
    return g;
  }
  let gw;

  // lines: [{ price, qty }]. Hours are measured back from the database clock.
  async function makeOrder({ lines = [{ price: 500, qty: 2 }], discountRupees = 0, deliveredHoursAgo = 1, shipping = "DELIVERED", guest = false } = {}) {
    const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
    const total = subtotal - discountRupees;
    const order = await one(
      `INSERT INTO orders (user_id, guest_name, guest_mobile, is_guest_order, subtotal, discount, total_amount,
         payment_status, shipping_status, shipping_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PAID',$8,'{"recipient_name":"T"}') RETURNING id, order_number`,
      [guest ? null : fx.userId, guest ? "Guest" : null, guest ? guestMobile : null, guest, subtotal, discountRupees, total, shipping],
    );
    mine.push(order.id);
    const itemIds = [];
    for (const [index, line] of lines.entries()) {
      const item = await one(
        `INSERT INTO order_items (order_id, product_id, variant_id, product_name, variant_name, sku, unit_price, quantity, line_total)
         VALUES ($1,$2,$3,$4,'A','SKU',$5,$6,$7) RETURNING id`,
        [order.id, fx.productId, fx.varA, `Item ${index + 1}`, line.price, line.qty, line.price * line.qty],
      );
      itemIds.push(item.id);
    }
    if (shipping === "DELIVERED") {
      await pool.query(
        `INSERT INTO order_status_history (order_id, status, source, description, event_timestamp)
         VALUES ($1,'DELIVERED','ADMIN','Delivered', NOW() - ($2 * INTERVAL '1 minute'))`,
        [order.id, Math.round(deliveredHoursAgo * 60)],
      );
    }
    const pay = await one(
      `INSERT INTO payments (order_id, razorpay_order_id, razorpay_payment_id, amount, status, method, gateway_amount_paise, gateway_currency)
       VALUES ($1,$2,$3,$4,'CAPTURED','card',$5,'INR') RETURNING id`,
      [order.id, `order_${randomBytes(6).toString("hex")}`, `pay_${randomBytes(6).toString("hex")}`, total, total * 100],
    );
    return { ...order, itemIds, itemId: itemIds[0], paymentId: pay.id };
  }

  const publishPolicy = (extra = {}) =>
    svc.savePolicy(
      { is_published: true, policy_text: "Test policy", return_window_days: null, exchange_window_days: null,
        refund_includes_shipping: null, reverse_shipping_payer: "STORE", exchange_price_difference_mode: null, excluded_notes: "", ...extra },
      admin.id,
    );

  async function submit(order, items, extra = {}) {
    const lookup = await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile });
    return svc.submitRequest(lookup.token, { type: "RETURN", items, ...extra });
  }
  const claim = (order, over = {}) =>
    submit(order, [{ order_item_id: order.itemId, quantity: 1 }], {
      category: "WRONG_DAMAGED", issue_type: "DAMAGED_ITEM", comments: "The box arrived crushed and the item is broken.", ...over,
    });
  const ret = (order, qty = 1, over = {}) =>
    submit(order, [{ order_item_id: order.itemId, quantity: qty }], { category: "CUSTOMER_RETURN", reason_code: "CHANGED_MIND", ...over });
  const exchange = (order, qty = 1) =>
    submit(order, [{ order_item_id: order.itemId, quantity: qty }], { type: "EXCHANGE", reason_code: "SIZE_OR_FIT" });
  // Simulates the passage of time for one request (and its order's delivery).
  async function age(req, hours) {
    await pool.query(
      `UPDATE return_requests SET requested_at = requested_at - ($2 * INTERVAL '1 hour'),
         admin_approval_deadline = admin_approval_deadline - ($2 * INTERVAL '1 hour'),
         customer_submission_deadline = customer_submission_deadline - ($2 * INTERVAL '1 hour') WHERE id = $1`,
      [req.id, hours],
    );
    await pool.query(
      `UPDATE order_status_history SET event_timestamp = event_timestamp - ($2 * INTERVAL '1 hour')
       WHERE status = 'DELIVERED' AND order_id = (SELECT order_id FROM return_requests WHERE id = $1)`,
      [req.id, hours],
    );
  }
  const row = (id) => one("SELECT * FROM return_requests WHERE id = $1", [id]);
  // The published policy is shared by every test file running against this
  // database, so tests never change it. The refund rules ignore the policy's
  // payer, so these helpers edit one request's snapshot to prove it.
  const setPayer = (req, payer) =>
    pool.query(
      "UPDATE return_requests SET policy_snapshot = jsonb_set(policy_snapshot, '{reverse_shipping_payer}', to_jsonb($2::text)) WHERE id = $1",
      [req.id, payer],
    );
  const clearPayer = (req) =>
    pool.query("UPDATE return_requests SET policy_snapshot = policy_snapshot - 'reverse_shipping_payer' WHERE id = $1", [req.id]);
  const templatesFor = async (req) =>
    (await pool.query("SELECT template_key FROM email_notifications WHERE request_id=$1 ORDER BY created_at", [req.id])).rows.map((r) => r.template_key);
  const drain = async () => { let n; do { n = (await notif.processDue({ limit: 100, orderIds: mine })).processed; } while (n); };
  const toRefundPending = async (req) => {
    await svc.approve(req.id, admin);
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED", notes: "ok" });
  };

  test.before(async () => {
    admin.id = (await one("INSERT INTO admins (name, email, password_hash) VALUES ('A',$1,'x') RETURNING id", [`wfadm-${sfx}@example.test`])).id;
    fx.userId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Meera Buyer',$1,$2) RETURNING id", [email, mobile])).id;
    const cat = await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`C ${sfx}`, `c-${sfx}`]);
    fx.productId = (await one("INSERT INTO products (name, slug, sku, category_id, price, stock, active) VALUES ($1,$2,$3,$4,500,10,TRUE) RETURNING id",
      [`P ${sfx}`, `p-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), cat.id])).id;
    fx.varA = (await one("INSERT INTO product_variants (product_id, variant_name, price, stock) VALUES ($1,'A',500,9) RETURNING id", [fx.productId])).id;
    installGateway();
    gw = null;
    await publishPolicy();
  });
  test.beforeEach(() => {
    transport.captured.length = 0;
    transport.useCaptureForTests();
    gw = installGateway();
  });

  test.after(async () => {
    try {
      const orderIds = (await pool.query(
        "SELECT id FROM orders WHERE user_id = $1 OR guest_mobile = $2", [fx.userId, guestMobile])).rows.map((r) => r.id);
      const requestIds = (await pool.query("SELECT id FROM return_requests WHERE order_id = ANY($1)", [orderIds])).rows.map((r) => r.id);
      await pool.query("UPDATE orders SET exchange_request_id = NULL WHERE id = ANY($1)", [orderIds]);
      await pool.query("DELETE FROM email_notifications WHERE request_id = ANY($1) OR order_id = ANY($2)", [requestIds, orderIds]);
      await pool.query("DELETE FROM return_refunds WHERE request_id = ANY($1)", [requestIds]);
      await pool.query("DELETE FROM return_requests WHERE id = ANY($1)", [requestIds]);
      for (const table of ["inventory_reservations", "order_items", "payments", "order_status_history", "order_shipments", "coupon_usage"]) {
        await pool.query(`DELETE FROM ${table} WHERE order_id = ANY($1)`, [orderIds]);
      }
      await pool.query("DELETE FROM orders WHERE id = ANY($1)", [orderIds]);
      await pool.query("DELETE FROM inventory_transactions WHERE product_id = $1", [fx.productId]);
      await pool.query("DELETE FROM inventory WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id = $1)", [fx.productId]);
      await pool.query("DELETE FROM products WHERE id = $1", [fx.productId]);
      await pool.query("DELETE FROM categories WHERE slug = $1", [`c-${sfx}`]);
      await pool.query("DELETE FROM users WHERE id = $1", [fx.userId]);
      await pool.query("DELETE FROM admins WHERE id = $1", [admin.id]);
    } finally {
      transport.setTransportForTests(null);
      await pool.end();
    }
  });

  /* ------------------------- wrong / damaged claims ------------------------ */

  test("claim: customer can submit inside 48h; it is stored pending, never auto-approved", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 47.9 });
    const req = await claim(order);
    assert.equal(req.status, "REQUESTED");
    assert.equal(req.approval_state, "PENDING_APPROVAL");
    assert.equal(req.category, "WRONG_DAMAGED");
    assert.equal(req.issue_type, "DAMAGED_ITEM");
    const stored = await row(req.id);
    assert.equal(stored.admin_decision_at, null);
    assert.equal(stored.admin_approval_deadline, null, "no 24h SLA is invented for claims");
    const delivered = (await one("SELECT event_timestamp FROM order_status_history WHERE order_id=$1 AND status='DELIVERED'", [order.id])).event_timestamp;
    assert.equal(new Date(stored.customer_submission_deadline).getTime(), new Date(delivered).getTime() + 48 * 3600 * 1000);
    assert.equal(new Date(stored.delivered_at_snapshot).getTime(), new Date(delivered).getTime());
    // requested_at is the database clock
    const skew = await one("SELECT ABS(EXTRACT(EPOCH FROM (NOW() - requested_at))) AS s FROM return_requests WHERE id=$1", [req.id]);
    assert.ok(Number(skew.s) < 30);
    await new Promise((r) => setTimeout(r, 50));
    await drain();
    assert.equal((await row(req.id)).status, "REQUESTED");
  });

  test("claim: after 48h the customer submission is refused with 409, from delivery time not order time", async () => {
    const late = await makeOrder({ deliveredHoursAgo: 48.02 });
    await assert.rejects(claim(late), (e) => e.statusCode === 409 && /48-hour/.test(e.message));
    // order created long ago but delivered just now is still inside the window
    const order = await makeOrder({ deliveredHoursAgo: 1 });
    await pool.query("UPDATE orders SET created_at = NOW() - INTERVAL '30 days' WHERE id=$1", [order.id]);
    await claim(order);
    // a claim cannot be raised when delivery time is unknown
    const noStamp = await makeOrder({ deliveredHoursAgo: 1 });
    await pool.query("DELETE FROM order_status_history WHERE order_id=$1", [noStamp.id]);
    await assert.rejects(claim(noStamp), { statusCode: 409 });
    const undelivered = await makeOrder({ shipping: "SHIPPED" });
    await assert.rejects(claim(undelivered), { statusCode: 409 });
  });

  test("claim: lookup reports the remaining time or the expired state", async () => {
    const open = await makeOrder({ deliveredHoursAgo: 40 });
    const view = await svc.lookupOrder({ orderNumber: open.order_number, contact: mobile });
    assert.equal(view.eligibility.claim.open, true);
    assert.ok(view.eligibility.claim.remaining_seconds > 7 * 3600 && view.eligibility.claim.remaining_seconds <= 8 * 3600);
    const closed = await makeOrder({ deliveredHoursAgo: 60 });
    const v2 = await svc.lookupOrder({ orderNumber: closed.order_number, contact: mobile });
    assert.equal(v2.eligibility.eligible, true); // returns/exchanges still open under a policy with no window
    assert.equal(v2.eligibility.claim.open, false);
    assert.equal(v2.eligibility.claim.reason, "WINDOW_EXPIRED");
  });

  test("claim: input validation and duplicate active claims", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 2 });
    await assert.rejects(claim(order, { issue_type: undefined }), { statusCode: 400 });
    await assert.rejects(claim(order, { issue_type: "MISSING_ITEM" }), { statusCode: 400 });
    await assert.rejects(claim(order, { comments: "broken" }), { statusCode: 400 });
    await assert.rejects(claim(order, { type: "EXCHANGE" }), { statusCode: 400 });
    const first = await claim(order);
    await assert.rejects(claim(order), (e) => e.statusCode === 409 && /already have an active/.test(e.message));
    await svc.reject(first.id, admin, "Photos do not show damage");
    await claim(order); // allowed again once rejected
  });

  test("claim: admin can approve or reject long after the 48h customer window and the 24h SLA", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 2 }, { price: 300, qty: 1 }], deliveredHoursAgo: 5 });
    const a = await claim(order);
    const b = await submit(order, [{ order_item_id: order.itemIds[1], quantity: 1 }], {
      category: "WRONG_DAMAGED", issue_type: "WRONG_ITEM", comments: "I received a different product entirely.",
    });
    await age(a, 24 * 9); // nine days later
    const before = await row(a.id);
    const approved = await svc.approve(a.id, admin, "Verified from the photos");
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.approval_state, "APPROVED");
    const after = await row(a.id);
    assert.ok(after.admin_decision_at > before.requested_at);
    assert.equal(after.admin_decision_reason, "Verified from the photos");
    assert.equal(after.admin_decision_by, admin.id);
    assert.equal(new Date(after.requested_at).getTime(), new Date(before.requested_at).getTime(), "submission timestamp is never overwritten");
    const rejected = await svc.reject(b.id, admin, "Item matches the order");
    assert.equal(rejected.status, "REJECTED");
    assert.equal((await row(b.id)).admin_decision_reason, "Item matches the order");
    // the customer window stays closed, and the window is not reopened by the decision
    const orderLate = await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile });
    assert.equal(orderLate.eligibility.claim.open, false);
    await assert.rejects(
      submit(order, [{ order_item_id: order.itemIds[1], quantity: 1 }], { category: "WRONG_DAMAGED", issue_type: "WRONG_ITEM", comments: "Trying again after the window." }),
      { statusCode: 409 },
    );
    // reject requires a reason
    const c = await makeOrder({ deliveredHoursAgo: 1 });
    const third = await claim(c);
    await assert.rejects(svc.reject(third.id, admin, " "), { statusCode: 400 });
  });

  test("claim: approved claim - SGS pays transport, customer deduction is zero, full item refund", async () => {
    const order = await makeOrder({ lines: [{ price: 1000, qty: 1 }], deliveredHoursAgo: 3 });
    const req = await claim(order);
    await setPayer(req, "CUSTOMER"); // a normal return would deduct; an approved claim must not
    await svc.approve(req.id, admin, "Approved");
    let detail = await svc.recordTransportCharge(req.id, admin, 8000); // what SGS paid
    assert.equal(detail.refund_calculation.status, "COMPUTED");
    assert.equal(detail.refund_calculation.transport_payer, "STORE");
    assert.equal(detail.refund_calculation.customer_transport_deduction_paise, 0);
    assert.equal(detail.refund_calculation.final_refund_paise, 100000);
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED" });
    detail = await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls[0].params.amount, 100000);
    assert.equal(detail.status, "REFUNDED");
  });

  /* ----------------------- customer-initiated returns ----------------------- */

  test("return: stores submission time and a 24h admin deadline", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 24 * 4 });
    const req = await ret(order);
    const stored = await row(req.id);
    assert.equal(stored.request_category, "CUSTOMER_RETURN");
    assert.equal(new Date(stored.admin_approval_deadline).getTime(), new Date(stored.requested_at).getTime() + 24 * 3600 * 1000);
    assert.equal(req.approval_state, "PENDING_APPROVAL");
    assert.ok(req.admin_approval_deadline && req.requested_at);
    // the customer-side deadline is only set when the policy defines a window
    assert.equal(stored.customer_submission_deadline, null);
  });

  test("return: the published policy window is enforced against the database clock", () => {
    const delivered = (hoursAgo) => new Date(Date.UTC(2027, 0, 20) - hoursAgo * 3600 * 1000);
    const order = (hoursAgo) => ({
      payment_status: "PAID", shipping_status: "DELIVERED", delivered_at: delivered(hoursAgo), db_now: new Date(Date.UTC(2027, 0, 20)),
    });
    const policy = { return_window_days: 5, exchange_window_days: 2 };
    const open = svc.eligibility(order(24 * 4), policy);
    assert.deepEqual(open.allowed_types, ["RETURN"]); // 4 days: inside the 5-day return window, past the 2-day exchange window
    assert.equal(new Date(open.return_deadline).getTime(), delivered(24 * 4).getTime() + 5 * 24 * 3600 * 1000);
    assert.equal(open.claim.open, false);
    const closed = svc.eligibility(order(24 * 6), policy);
    assert.equal(closed.eligible, false);
    assert.equal(closed.reason, "WINDOW_CLOSED");
    // a claim keeps the order eligible while only the 48-hour window is open
    const fresh = svc.eligibility(order(10), { return_window_days: 1, exchange_window_days: 1 });
    assert.equal(fresh.claim.open, true);
    assert.ok(fresh.claim.remaining_seconds > 37 * 3600);
  });

  test("return: overdue stays pending, never auto-decided, and admin can still approve or reject", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 2 }, { price: 200, qty: 1 }], deliveredHoursAgo: 2 });
    const a = await ret(order, 1);
    const b = await submit(order, [{ order_item_id: order.itemIds[1], quantity: 1 }], { category: "CUSTOMER_RETURN", reason_code: "OTHER" });
    // an identical pending request for the same item is refused as a duplicate
    await assert.rejects(ret(order, 1), (e) => e.statusCode === 409 && /already have an active/.test(e.message));
    await age(a, 30);
    await age(b, 30);
    await new Promise((r) => setTimeout(r, 20));
    await drain();
    const overdueA = await svc.adminDetail(a.id);
    assert.equal(overdueA.status, "REQUESTED");
    assert.equal(overdueA.approval_state, "OVERDUE");
    assert.ok(overdueA.approval_overdue_seconds >= 6 * 3600 - 5);
    assert.equal(overdueA.approval_remaining_seconds, null);
    const list = await svc.adminList({ overdue: true, page: 1, limit: 100 });
    assert.ok(list.requests.some((r) => r.id === a.id && r.approval_state === "OVERDUE"));
    const stats = await svc.adminStats("RETURN", "CUSTOMER_RETURN");
    assert.ok(stats.overdue >= 2);
    assert.equal((await svc.approve(a.id, admin, "Late but fine")).status, "APPROVED");
    assert.equal((await svc.reject(b.id, admin, "Outside policy")).status, "REJECTED");
    const decided = await svc.adminDetail(a.id);
    assert.equal(decided.approval_overdue_seconds, null);
    assert.ok(decided.admin_decision_at);
    // within the SLA the remaining time counts down
    const c = await makeOrder({ deliveredHoursAgo: 2 });
    const pending = await svc.adminDetail((await ret(c)).id);
    assert.ok(pending.approval_remaining_seconds > 23 * 3600);
  });

  test("return: concurrent approve/reject yields exactly one decision and one email", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 2 });
    const req = await ret(order);
    const results = await Promise.allSettled([
      svc.approve(req.id, admin, "go"),
      svc.reject(req.id, admin, "no"),
      svc.approve(req.id, admin, "go again"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").every((r) => r.reason.statusCode === 409), true);
    const keys = await templatesFor(req);
    assert.equal(keys.filter((k) => k === "REQUEST_APPROVED" || k === "REQUEST_REJECTED").length, 1);
    await assert.rejects(svc.approve(req.id, admin), { statusCode: 409 });
    assert.equal((await templatesFor(req)).filter((k) => k === "REQUEST_APPROVED" || k === "REQUEST_REJECTED").length, 1);
  });

  /* --------------------------- refund calculation --------------------------- */

  test("refund: discount is allocated per line and partial returns add up exactly", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 2 }, { price: 250, qty: 2 }], discountRupees: 150, deliveredHoursAgo: 2 });
    const first = await ret(order, 1);
    const approvedFirst = await svc.approve(first.id, admin);
    // A: gross 1000 gets 100 of the 150 discount => one unit 500 - 50 = 450
    assert.equal(approvedFirst.refund_calculation.original_item_paise, 50000);
    assert.equal(approvedFirst.refund_calculation.allocated_discount_paise, 5000);
    assert.equal(approvedFirst.refund_calculation.refundable_item_paise, 45000);
    assert.equal(approvedFirst.refund_calculation.status, "TRANSPORT_CHARGE_REQUIRED");
    assert.equal(approvedFirst.refund_calculation.final_refund_paise, null);
    const second = await ret(order, 1);
    const approvedSecond = await svc.approve(second.id, admin);
    assert.equal(approvedSecond.refund_calculation.refundable_item_paise, 45000);
    // returning both A units together equals the whole line's net (1000 - 100)
    assert.equal(approvedFirst.refund_calculation.refundable_item_paise + approvedSecond.refund_calculation.refundable_item_paise, 90000);
    const charged = await svc.recordTransportCharge(first.id, admin, 0, "Customer posted it back herself");
    assert.equal(charged.refund_calculation.final_refund_paise, 45000);
  });

  test("refund: customer-paid transport is recorded once, deducted once and sent to Razorpay exactly", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 2 }], deliveredHoursAgo: 2 });
    const req = await ret(order, 2);
    await setPayer(req, "STORE"); // an old snapshot saying STORE must not matter
    await toRefundPending(req);
    // no recorded charge -> automatic refund refused (missing input, never guessed)
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), (e) => e.statusCode === 409 && /transport charge/i.test(e.message));
    assert.equal(gw.calls.length, 0);
    await assert.rejects(svc.recordTransportCharge(req.id, admin, -1), { statusCode: 400 });
    const detail = await svc.recordTransportCharge(req.id, admin, 8000, "Delhivery invoice 123");
    assert.equal(detail.refund_calculation.status, "COMPUTED");
    assert.equal(detail.refund_calculation.transport_payer, "CUSTOMER");
    assert.equal(detail.refund_calculation.policy_snapshot_payer, "STORE");
    assert.equal(detail.refund_calculation.customer_transport_deduction_paise, 8000);
    // audit: who, when, why, in integer paise
    assert.equal(detail.transport_charge_paise, 8000);
    assert.equal(detail.transport_charge_recorded_by, admin.id);
    assert.ok(detail.transport_charge_recorded_at);
    assert.equal(detail.transport_charge_reason, "Delhivery invoice 123");
    const auditEvent = detail.history.find((h) => h.event_type === "TRANSPORT_CHARGE_RECORDED");
    assert.equal(auditEvent.actor_id, admin.id);
    assert.equal(auditEvent.customer_visible, false);
    assert.equal(auditEvent.metadata.amount_paise, 8000);
    // a second record (a correction or a double click) is refused, nothing is deducted twice
    await assert.rejects(svc.recordTransportCharge(req.id, admin, 100, "again"), (e) => e.statusCode === 409 && /already been recorded/.test(e.message));
    assert.equal((await row(req.id)).transport_charge_paise, "8000");
    assert.equal(detail.refund_calculation.final_refund_paise, 92000);
    // the customer sees the same numbers; nothing is hard-coded
    const customer = (await svc.listMine(fx.userId)).find((r) => r.id === req.id);
    assert.equal(customer.refund_breakdown.final_refund_amount, 920);
    assert.equal(customer.refund_breakdown.customer_transport_deduction, 80);
    assert.equal(customer.refund_breakdown.original_item_amount, 1000);
    assert.equal(customer.refund_stage, "APPROVED");
    const customerText = JSON.stringify(customer);
    for (const secret of ["transport_charge_reason", "transport_charge_recorded_by", "Delhivery invoice", "policy_snapshot_payer"]) {
      assert.equal(customerText.includes(secret), false, secret);
    }
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true, amount_paise: 100000 }), { statusCode: 400 });
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true, amount_paise: 99999999 }), { statusCode: 400 });
    const done = await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls.length, 1);
    assert.equal(gw.calls[0].params.amount, 92000);
    assert.equal(Number(done.refunds[0].amount_paise), 92000);
    assert.equal(done.status, "REFUNDED");
    const snapshot = (await one("SELECT calculation_snapshot FROM return_refunds WHERE request_id=$1", [req.id])).calculation_snapshot;
    assert.equal(snapshot.final_refund_paise, 92000);
    assert.equal(snapshot.customer_transport_deduction_paise, 8000);
    assert.equal(snapshot.status, "COMPUTED");
    assert.equal(snapshot.transport_payer, "CUSTOMER");
    assert.equal((await svc.listMine(fx.userId)).find((r) => r.id === req.id).refund_stage, "COMPLETED");
    // transport cannot be changed once the refund exists
    await assert.rejects(svc.recordTransportCharge(req.id, admin, 100, "late"), { statusCode: 409 });
  });

  test("refund: transport above the refundable amount never produces a negative refund", async () => {
    const order = await makeOrder({ lines: [{ price: 50, qty: 1 }], deliveredHoursAgo: 2 });
    const req = await ret(order, 1);
    await toRefundPending(req);
    const detail = await svc.recordTransportCharge(req.id, admin, 9000, "Courier bill");
    assert.equal(detail.refund_calculation.final_refund_paise, 0);
    assert.equal(detail.refund_calculation.customer_transport_deduction_paise, 5000);
    assert.equal(detail.refund_calculation.uncovered_transport_paise, 4000);
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), (e) => e.statusCode === 409 && /No refund is due/.test(e.message));
    assert.equal(gw.calls.length, 0);
  });

  test("refund: no recorded transport charge means no refund, and no manual amount can bypass it", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const req = await ret(order, 1);
    await clearPayer(req); // the snapshot has no payer at all
    const approved = await svc.approve(req.id, admin);
    assert.equal(approved.refund_calculation.status, "TRANSPORT_CHARGE_REQUIRED");
    assert.equal(approved.refund_calculation.transport_payer, "CUSTOMER");
    assert.equal(approved.refund_calculation.final_refund_paise, null);
    const customer = (await svc.listMine(fx.userId)).find((r) => r.id === req.id);
    assert.equal(customer.refund_breakdown.calculated, false);
    assert.equal(customer.refund_breakdown.final_refund_amount, null);
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED" });
    for (const body of [{ confirm: true }, { confirm: true, amount_paise: 45000 }, { confirm: true, amount_paise: 50000 }, { confirm: true, amount_paise: 1 }]) {
      await assert.rejects(svc.initiateRefund(req.id, admin, body), (e) => e.statusCode === 409 && /transport charge/i.test(e.message));
    }
    assert.equal(gw.calls.length, 0);
    assert.equal((await pool.query("SELECT 1 FROM return_refunds WHERE request_id=$1", [req.id])).rowCount, 0);
  });

  test("refund: a recorded 0 needs an explicit reason; with one it refunds the full item amount", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const req = await ret(order, 1);
    await toRefundPending(req);
    for (const reason of [undefined, "", "  ", "no"]) {
      await assert.rejects(svc.recordTransportCharge(req.id, admin, 0, reason), { statusCode: 400 });
    }
    assert.equal((await row(req.id)).transport_charge_paise, null, "a rejected record leaves nothing behind");
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 409 });
    const detail = await svc.recordTransportCharge(req.id, admin, 0, "Customer handed it to our rider");
    assert.equal(detail.transport_charge_paise, 0);
    assert.equal(detail.transport_charge_reason, "Customer handed it to our rider");
    assert.equal(detail.refund_calculation.final_refund_paise, 50000);
    await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls[0].params.amount, 50000);
    // the transport charge is not the outbound shipping charge
    assert.equal(Number((await one("SELECT shipping_amount FROM orders WHERE id=$1", [order.id])).shipping_amount), 0);
  });

  test("refund: outbound shipping paid at checkout is never refunded", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    await pool.query("UPDATE orders SET shipping_amount = 120, total_amount = total_amount + 120 WHERE id=$1", [order.id]);
    await pool.query("UPDATE payments SET gateway_amount_paise = gateway_amount_paise + 12000 WHERE id=$1", [order.paymentId]);
    const req = await ret(order, 1);
    await toRefundPending(req);
    await svc.recordTransportCharge(req.id, admin, 3000, "Courier bill");
    await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls[0].params.amount, 47000); // 500 item - 30 return transport; the 120 outbound is untouched
  });

  test("refund: duplicate and concurrent charge records leave exactly one charge and one audit event", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const req = await ret(order, 1);
    await toRefundPending(req);
    const results = await Promise.allSettled([
      svc.recordTransportCharge(req.id, admin, 8000, "first"),
      svc.recordTransportCharge(req.id, admin, 9000, "second"),
      svc.recordTransportCharge(req.id, admin, 8000, "first"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.statusCode === 409));
    const events = (await pool.query("SELECT 1 FROM return_request_events WHERE request_id=$1 AND event_type='TRANSPORT_CHARGE_RECORDED'", [req.id])).rowCount;
    assert.equal(events, 1);
    const stored = Number((await row(req.id)).transport_charge_paise);
    assert.ok([8000, 9000].includes(stored));
    // the single recorded charge is deducted once: concurrent refund clicks make one gateway call
    const clicks = await Promise.allSettled([svc.initiateRefund(req.id, admin, { confirm: true }), svc.initiateRefund(req.id, admin, { confirm: true })]);
    assert.equal(clicks.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(gw.calls.length, 1);
    assert.equal(gw.calls[0].params.amount, 50000 - stored);
  });

  /* -------------------------- transport charge correction ------------------------- */

  const correct = (req, amountPaise, expectedPaise, reason = "Corrected from the courier invoice") =>
    svc.correctTransportCharge(req.id, admin, { amountPaise, expectedPaise, reason });
  const history = (req) =>
    pool.query("SELECT * FROM return_transport_charge_history WHERE request_id=$1 ORDER BY sequence", [req.id]).then((r) => r.rows);
  async function chargedReturn(charge = 8000, qty = 2) {
    const order = await makeOrder({ lines: [{ price: 500, qty }], deliveredHoursAgo: 2 });
    const req = await ret(order, qty);
    await toRefundPending(req);
    await svc.recordTransportCharge(req.id, admin, charge, "Courier bill");
    return req;
  }

  test("correction: the latest amount is used, and the original plus every correction stay in the history", async () => {
    const req = await chargedReturn(8000);
    let detail = await svc.adminDetail(req.id);
    assert.equal(detail.transport_charge_correctable, true);
    assert.equal(detail.refund_calculation.final_refund_paise, 92000);
    detail = await correct(req, 6000, 8000, "Invoice was for 60, not 80");
    assert.equal(detail.transport_charge_paise, 6000);
    assert.equal(detail.refund_calculation.customer_transport_deduction_paise, 6000);
    assert.equal(detail.refund_calculation.final_refund_paise, 94000);
    detail = await correct(req, 0, 6000, "Courier waived the charge");
    assert.equal(detail.refund_calculation.final_refund_paise, 100000);
    const rows = await history(req);
    assert.deepEqual(rows.map((r) => [r.sequence, r.kind, r.previous_amount_paise, Number(r.amount_paise)]).map((r) => [r[0], r[1], r[2] === null ? null : Number(r[2]), r[3]]),
      [[1, "RECORDED", null, 8000], [2, "CORRECTED", 8000, 6000], [3, "CORRECTED", 6000, 0]]);
    assert.equal(rows[0].reason, "Courier bill");
    assert.equal(rows[1].reason, "Invoice was for 60, not 80");
    assert.ok(rows.every((r) => r.admin_id === admin.id && r.created_at));
    // the admin view lists them in order, with integer paise
    detail = await svc.adminDetail(req.id);
    assert.deepEqual(detail.transport_charge_history.map((h) => h.amount_paise), [8000, 6000, 0]);
    assert.equal(detail.transport_charge_reason, "Courier waived the charge");
    const events = detail.history.filter((h) => h.event_type === "TRANSPORT_CHARGE_CORRECTED");
    assert.equal(events.length, 2);
    assert.equal(events[0].metadata.previous_paise, 8000);
    assert.equal(events.every((e) => e.customer_visible === false && e.actor_id === admin.id), true);
    // the refund sent to Razorpay uses only the latest amount
    await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls.length, 1);
    assert.equal(gw.calls[0].params.amount, 100000);
  });

  test("correction: needs a reason, the amount the admin saw, and an actual change", async () => {
    const req = await chargedReturn(8000);
    for (const reason of [undefined, "", "  ", "ab"]) {
      await assert.rejects(svc.correctTransportCharge(req.id, admin, { amountPaise: 5000, expectedPaise: 8000, reason }), { statusCode: 400 });
    }
    await assert.rejects(correct(req, 0, 8000, ""), { statusCode: 400 }); // a zero still needs its reason
    await assert.rejects(correct(req, -1, 8000), { statusCode: 400 });
    await assert.rejects(correct(req, 5000.5, 8000), { statusCode: 400 });
    await assert.rejects(correct(req, 5000, 7000), (e) => e.statusCode === 409 && /changed by someone else/.test(e.message));
    await assert.rejects(correct(req, 8000, 8000), (e) => e.statusCode === 409 && /same as the current/.test(e.message));
    assert.equal((await history(req)).length, 1, "failed attempts leave no trace");
    assert.equal(Number((await row(req.id)).transport_charge_paise), 8000);
  });

  test("correction: duplicate and concurrent submissions apply exactly once", async () => {
    const req = await chargedReturn(8000);
    const results = await Promise.allSettled([correct(req, 6000, 8000), correct(req, 6000, 8000), correct(req, 7000, 8000)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.statusCode === 409));
    const rows = await history(req);
    assert.equal(rows.length, 2);
    assert.equal(Number(rows[1].amount_paise), Number((await row(req.id)).transport_charge_paise));
    assert.equal((await pool.query("SELECT 1 FROM return_request_events WHERE request_id=$1 AND event_type='TRANSPORT_CHARGE_CORRECTED'", [req.id])).rowCount, 1);
    // a double click after success is a duplicate too
    await assert.rejects(correct(req, Number(rows[1].amount_paise), 8000), { statusCode: 409 });
    assert.equal((await history(req)).length, 2);
  });

  test("correction: blocked once a refund exists, including a failed one and while processing", async () => {
    const req = await chargedReturn(8000);
    gw.reject = true;
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 502 });
    const afterFail = await svc.adminDetail(req.id);
    assert.equal(afterFail.status, "REFUND_PENDING");
    assert.equal(afterFail.transport_charge_correctable, false);
    await assert.rejects(correct(req, 1000, 8000), (e) => e.statusCode === 409 && /refund has started/.test(e.message));
    gw.reject = false;
    gw.nextStatus = "pending";
    const processing = await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(processing.status, "REFUND_PROCESSING");
    await assert.rejects(correct(req, 1000, 8000), { statusCode: 409 });
    assert.equal(gw.calls.at(-1).params.amount, 92000, "the refund used the amount in force when it started");
    assert.equal((await history(req)).length, 1);
    assert.equal(Number((await row(req.id)).transport_charge_paise), 8000);
  });

  test("correction: not available for wrong/damaged claims or before a charge exists", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const claimReq = await claim(order);
    await svc.approve(claimReq.id, admin, "ok");
    await svc.recordTransportCharge(claimReq.id, admin, 5000, "SGS paid the courier");
    await assert.rejects(correct(claimReq, 0, 5000), (e) => e.statusCode === 409 && /paid by SGS/.test(e.message));
    const detail = await svc.adminDetail(claimReq.id);
    assert.equal(detail.transport_charge_correctable, false);
    assert.equal(detail.refund_calculation.transport_payer, "STORE");
    assert.equal(detail.refund_calculation.customer_transport_deduction_paise, 0);
    assert.equal(Number(detail.transport_charge_paise), 5000);
    const o2 = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const none = await ret(o2, 1);
    await svc.approve(none.id, admin);
    await assert.rejects(correct(none, 1000, 0), (e) => e.statusCode === 409 && /record it first/.test(e.message));
    const o3 = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const pending = await ret(o3, 1);
    await assert.rejects(correct(pending, 1000, 0), { statusCode: 409 });
    const ex = await exchange(await makeOrder({ deliveredHoursAgo: 2 }), 1);
    await assert.rejects(correct(ex, 1000, 0), { statusCode: 409 });
  });

  test("correction history is immutable at the database level", async () => {
    const req = await chargedReturn(8000);
    await correct(req, 7000, 8000);
    await assert.rejects(pool.query("UPDATE return_transport_charge_history SET amount_paise = 1 WHERE request_id=$1", [req.id]), /immutable/);
    await assert.rejects(pool.query("DELETE FROM return_transport_charge_history WHERE request_id=$1", [req.id]), /immutable/);
    await assert.rejects(pool.query("INSERT INTO return_transport_charge_history (request_id, sequence, kind, previous_amount_paise, amount_paise, reason) VALUES ($1,9,'CORRECTED',1,2,'x')", [req.id]), /check|violates/i);
    await assert.rejects(pool.query("INSERT INTO return_transport_charge_history (request_id, sequence, kind, amount_paise) VALUES ($1,1,'RECORDED',5)", [req.id]), /unique|duplicate/i);
    assert.equal((await history(req)).length, 2);
  });

  test("refund: historical customer returns cannot bypass the charge, and an admin can record it", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 2 }], deliveredHoursAgo: 2 });
    const req = await ret(order, 2);
    await toRefundPending(req);
    // make it look like a request from before this workflow existed
    await pool.query(
      `UPDATE return_requests SET request_category = NULL, refund_calculation = NULL, transport_charge_paise = NULL,
         policy_snapshot = policy_snapshot - 'reverse_shipping_payer' WHERE id = $1`,
      [req.id],
    );
    const before = JSON.stringify((await row(req.id)).policy_snapshot);
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 409 });
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true, amount_paise: 100000 }), { statusCode: 409 });
    assert.equal(gw.calls.length, 0);
    const detail = await svc.recordTransportCharge(req.id, admin, 6000, "Courier bill for the old request");
    assert.equal(detail.refund_calculation.transport_payer, "CUSTOMER");
    assert.equal(detail.refund_calculation.final_refund_paise, 94000);
    assert.equal(JSON.stringify((await row(req.id)).policy_snapshot), before, "the stored policy snapshot is never rewritten");
    await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls[0].params.amount, 94000);
  });

  test("refund: wrong/damaged claims use STORE whatever the snapshot says, and record no deduction", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const req = await claim(order);
    await setPayer(req, "CUSTOMER");
    await svc.approve(req.id, admin, "ok");
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED" });
    const detail = await svc.adminDetail(req.id);
    assert.equal(detail.refund_calculation.transport_payer, "STORE");
    assert.equal(detail.refund_calculation.customer_transport_deduction_paise, 0);
    assert.equal(detail.refund_calculation.policy_snapshot_payer, "CUSTOMER");
    // no charge needs recording; the refund is the full item amount
    await svc.initiateRefund(req.id, admin, { confirm: true });
    assert.equal(gw.calls[0].params.amount, 50000);
  });

  test("refund: exchanges have no refund calculation or transport charge", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 1 }], deliveredHoursAgo: 2 });
    const req = await exchange(order, 1);
    const approved = await svc.approve(req.id, admin, "ok");
    assert.equal(approved.refund_calculation, null);
    await assert.rejects(svc.recordTransportCharge(req.id, admin, 100, "x"), { statusCode: 409 });
    await assert.rejects(svc.initiateRefund(req.id, admin, { confirm: true }), { statusCode: 409 });
    assert.equal((await row(req.id)).transport_charge_paise, null);
  });

  test("customer API never exposes admin-only fields", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 2 });
    const req = await claim(order);
    await svc.approve(req.id, admin, "ok");
    const text = JSON.stringify((await svc.listMine(fx.userId)).find((r) => r.id === req.id));
    for (const secret of ["policy_snapshot", "admin_decision_by", "refund_calculation", "actor_id", "notifications", "razorpay"]) {
      assert.equal(text.includes(secret), false, secret);
    }
  });

  /* -------------------------------- exchanges ------------------------------- */

  test("exchange: records submission and decision times, needs manual approval, has no refund maths", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 24 * 20 }); // the exchange policy has no window
    const req = await exchange(order, 1);
    assert.equal(req.category, "EXCHANGE");
    const stored = await row(req.id);
    assert.equal(stored.admin_approval_deadline, null);
    assert.ok(stored.requested_at);
    assert.equal(req.status, "REQUESTED");
    const approved = await svc.approve(req.id, admin, "Exchange accepted");
    assert.equal(approved.refund_calculation, null);
    assert.ok(approved.admin_decision_at);
    const customer = (await svc.listMine(fx.userId)).find((r) => r.id === req.id);
    assert.equal(customer.refund_breakdown, null);
    assert.equal(customer.refund_stage, null);
    const o2 = await makeOrder({ deliveredHoursAgo: 2 });
    const rej = await svc.reject((await exchange(o2, 1)).id, admin, "Out of the exchange policy");
    assert.equal(rej.admin_decision_reason, "Out of the exchange policy");
    // an unapproved exchange cannot go on to a replacement
    const o3 = await makeOrder({ deliveredHoursAgo: 2 });
    const pending = await exchange(o3, 1);
    await assert.rejects(svc.createReplacementOrder(pending.id, admin), { statusCode: 409 });
  });

  test("exchange: customer lookup flags whether the exact variant is in stock", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 2 }], deliveredHoursAgo: 2 });
    let view = await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile });
    assert.equal(view.items[0].replacement_in_stock, true);
    await pool.query("UPDATE product_variants SET stock = 0 WHERE id = $1", [fx.varA]);
    view = await svc.lookupOrder({ orderNumber: order.order_number, contact: mobile });
    assert.equal(view.items[0].replacement_in_stock, false);
    await pool.query("UPDATE product_variants SET stock = 9 WHERE id = $1", [fx.varA]);
  });

  /* ---------------------------------- email --------------------------------- */

  test("email: submission, approval and rejection are queued once with category-specific copy", async () => {
    const order = await makeOrder({ lines: [{ price: 1000, qty: 1 }], deliveredHoursAgo: 2 });
    const wd = await claim(order);
    assert.deepEqual((await templatesFor(wd)).sort(), ["ADMIN_REQUEST_RECEIVED", "REQUEST_RECEIVED"]);
    await svc.approve(wd.id, admin, "Approved by the team");
    const second = await makeOrder({ deliveredHoursAgo: 2 });
    const rejected = await claim(second);
    await svc.reject(rejected.id, admin, "The photo shows no damage");
    const keys = await templatesFor(rejected);
    assert.equal(keys.includes("REQUEST_APPROVED"), false, "a rejected request never gets an approval email");
    assert.ok(keys.includes("REQUEST_REJECTED"));
    await drain();
    const toCustomer = transport.captured.filter((m) => m.to === email);
    const received = toCustomer.find((m) => m.text.includes(wd.reference) && /Pending approval/.test(m.text));
    assert.ok(received, "submission email shows the pending status");
    assert.match(received.text, /Wrong or damaged item/);
    assert.match(received.text, /Submitted: .* IST/);
    assert.match(received.text, /Damaged item received/);
    const approval = toCustomer.find((m) => /is approved/.test(m.subject) && m.text.includes(wd.reference));
    assert.match(approval.text, /covers the applicable return transportation/);
    assert.match(approval.text, /Customer transport deduction: ₹0\.00/);
    assert.match(approval.text, /Final refund amount: ₹1,000\.00/);
    const rejection = toCustomer.find((m) => m.text.includes(rejected.reference) && /Update on your/.test(m.subject));
    assert.match(rejection.text, /The photo shows no damage/);
    assert.equal(rejection.text.includes("is approved"), false);
  });

  test("email: customer return approval carries the real breakdown; refund emails follow actual refund state", async () => {
    const order = await makeOrder({ lines: [{ price: 500, qty: 2 }], deliveredHoursAgo: 2 });
    const req = await ret(order, 2);
    await svc.approve(req.id, admin, "ok");
    await svc.recordTransportCharge(req.id, admin, 8000, "Courier bill");
    await drain();
    const approvalMail = transport.captured.find((m) => /is approved/.test(m.subject));
    // approval-time snapshot: the transport charge was not known yet
    assert.match(approvalMail.text, /Item amount: ₹1,000\.00/);
    assert.match(approvalMail.text, /Final refund: Will be confirmed by our team/);
    assert.equal(approvalMail.text.includes("₹920"), false);
    await svc.confirmReceipt(req.id, admin);
    await svc.inspect(req.id, admin, { outcome: "APPROVED" });
    gw.nextStatus = "pending";
    await svc.initiateRefund(req.id, admin, { confirm: true });
    await drain();
    let keys = await templatesFor(req);
    assert.ok(keys.includes("REFUND_PROCESSING"));
    assert.equal(keys.includes("REFUND_COMPLETED"), false, "no completion email before Razorpay confirms");
    const processing = transport.captured.find((m) => /being processed/.test(m.subject));
    assert.match(processing.text, /₹920\.00/);
    assert.match(processing.text, /Refund reference: rfnd_/);
    env.razorpayWebhookSecret = "whsec_wf";
    const body = Buffer.from(JSON.stringify({ id: "evt_wf", event: "refund.processed", payload: { refund: { entity: { id: gw.refunds[0].id, notes: gw.refunds[0].notes } } } }));
    await orderService.handleWebhook(body, createHmac("sha256", "whsec_wf").update(body).digest("hex"));
    await orderService.handleWebhook(body, createHmac("sha256", "whsec_wf").update(body).digest("hex"));
    await drain();
    keys = await templatesFor(req);
    assert.equal(keys.filter((k) => k === "REFUND_COMPLETED").length, 1);
  });

  test("email: an exchange gets submitted, approved and rejected emails", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 2 });
    const ok = await exchange(order, 1);
    await svc.approve(ok.id, admin, "go");
    const o2 = await makeOrder({ deliveredHoursAgo: 2 });
    const no = await exchange(o2, 1);
    await svc.reject(no.id, admin, "Not eligible");
    assert.deepEqual((await templatesFor(ok)).sort(), ["ADMIN_REQUEST_RECEIVED", "REQUEST_APPROVED", "REQUEST_RECEIVED"]);
    assert.deepEqual((await templatesFor(no)).sort(), ["ADMIN_REQUEST_RECEIVED", "REQUEST_RECEIVED", "REQUEST_REJECTED"]);
  });

  test("email: provider failure never rolls back an approval; guests without an email are recorded as skipped", async () => {
    const order = await makeOrder({ deliveredHoursAgo: 2 });
    const req = await ret(order);
    transport.setTransportForTests(async () => {
      throw Object.assign(new Error("provider down"), { kind: "TRANSIENT", code: "ENETWORK" });
    });
    await svc.approve(req.id, admin, "ok");
    await drain();
    assert.equal((await row(req.id)).status, "APPROVED");
    const failed = (await pool.query("SELECT status FROM email_notifications WHERE request_id=$1 AND template_key='REQUEST_APPROVED'", [req.id])).rows[0];
    assert.equal(failed.status, "FAILED");
    transport.useCaptureForTests();
    await pool.query("UPDATE email_notifications SET next_attempt_at = NOW() WHERE request_id=$1", [req.id]);
    await drain();
    assert.equal((await pool.query("SELECT status FROM email_notifications WHERE request_id=$1 AND template_key='REQUEST_APPROVED'", [req.id])).rows[0].status, "ACCEPTED");
    assert.equal(transport.captured.filter((m) => /is approved/.test(m.subject)).length, 1, "retry sends once");

    const guestOrder = await makeOrder({ guest: true, deliveredHoursAgo: 2 });
    const lookup = await svc.lookupOrder({ orderNumber: guestOrder.order_number, contact: guestMobile });
    const guestReq = await svc.submitRequest(lookup.token, {
      type: "RETURN", category: "CUSTOMER_RETURN", reason_code: "OTHER", items: [{ order_item_id: guestOrder.itemId, quantity: 1 }],
    });
    const detail = await svc.adminDetail(guestReq.id);
    assert.equal(detail.status, "REQUESTED");
    assert.equal(detail.email_unavailable, true);
    assert.ok(detail.notifications.every((n) => n.recipient_type !== "CUSTOMER" || n.skip_reason === "NO_RECIPIENT"));
  });

  /* ---------------------------------- HTTP ---------------------------------- */

  test("HTTP: new admin routes are authenticated and validated", async () => {
    const app = require("../../src/app");
    const server = await new Promise((resolve) => { const sv = app.listen(0, "127.0.0.1", () => resolve(sv)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, url, body) =>
      fetch(base + url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    try {
      assert.equal((await call("POST", "/api/admin/returns/x/transport-charge", { amount_paise: 1 })).status, 401);
      assert.equal((await call("POST", "/api/admin/returns/x/refund", { confirm: true, amount_paise: 1 })).status, 401);
      const correction = { amount_paise: 1, expected_paise: 2, reason: "typo" };
      assert.equal((await call("POST", "/api/admin/returns/x/transport-charge/correct", correction)).status, 401);
      const customerCookie = `sgs_auth_token=${require("jsonwebtoken").sign({ sub: fx.userId, type: "customer" }, env.jwtSecret)}`;
      const asCustomer = await fetch(`${base}/api/admin/returns/x/transport-charge/correct`, {
        method: "POST", headers: { "content-type": "application/json", cookie: customerCookie }, body: JSON.stringify(correction),
      });
      assert.ok([401, 403].includes(asCustomer.status), "a customer session cannot correct charges");
      assert.equal((await call("GET", "/api/admin/returns?category=WRONG_DAMAGED&overdue=true")).status, 401);
      const lookup = await (await call("POST", "/api/returns/lookup", { order_number: (await makeOrder({ deliveredHoursAgo: 2 })).order_number, contact: mobile })).json();
      assert.equal(lookup.data.eligibility.claim.open, true);
      assert.ok(lookup.data.eligibility.server_time);
      const bad = await call("POST", "/api/returns/requests", { token: lookup.data.token, type: "RETURN", category: "WRONG_DAMAGED", issue_type: "NOPE", items: [{ order_item_id: lookup.data.items[0].order_item_id, quantity: 1 }] });
      assert.equal(bad.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
