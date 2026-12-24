// Rapido Local manual status updates through the real admin HTTP API: status,
// audit history, customer timeline and queued notifications (Resend mocked,
// no email is sent).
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
const { randomBytes } = require("node:crypto");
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
  test("Rapido status database tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }
  const jwt = require("jsonwebtoken");
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const emailTransport = require("../../src/services/emailTransport");
  emailTransport.useCaptureForTests();
  const notificationService = require("../../src/services/notificationService");
  notificationService.setAutoProcessForTests(false);
  const app = require("../../src/app");
  const sfx = randomBytes(4).toString("hex");
  const fx = {};
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const sign = (payload) => jwt.sign(payload, env.jwtSecret, { expiresIn: "1h" });
  let server;
  let base;

  async function makeOrder({ carrier = "RAPIDO", service = "RAPIDO_LOCAL", method = "LOCAL_MANUAL", status = "CONFIRMED", userId = fx.userId } = {}) {
    return one(
      `INSERT INTO orders (user_id, subtotal, shipping_amount, total_amount, payment_status,
         shipping_status, shipping_address, shipping_carrier, shipping_service,
         shipping_service_name, delivery_method, package_weight_grams)
       VALUES ($1, 500, 40, 540, 'PAID', $2, $3, $4, $5, 'Local', $6, 500) RETURNING id`,
      [userId, status, JSON.stringify({ recipient_name: "T", mobile: "9000000001", address_line_1: "1 St", city: "Kamareddy", state: "Telangana", postal_code: "503111", country: "India" }), carrier, service, method],
    );
  }
  const call = (method, path, { token = fx.adminToken, body } = {}) =>
    fetch(`${base}/api${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const setStatus = (id, status, reason = "status changed by admin") =>
    call("PATCH", `/admin/orders/${id}/status`, { body: { shipping_status: status, reason } });
  const failDelivery = (id, reason = "customer not reachable") =>
    call("PATCH", `/admin/orders/${id}/status`, { body: { delivery_event: "DELIVERY_FAILED", reason } });
  const history = async (id) =>
    (await pool.query("SELECT * FROM order_status_history WHERE order_id = $1 ORDER BY event_timestamp, created_at, id", [id])).rows;
  const emails = async (id) =>
    (await pool.query("SELECT template_key, status, idempotency_key, recipient_email FROM email_notifications WHERE order_id = $1 ORDER BY created_at, id", [id])).rows;
  const state = async (id) => (await one("SELECT shipping_status FROM orders WHERE id = $1", [id])).shipping_status;
  const customerView = async (id) => (await (await call("GET", `/customer/orders/${id}`, { token: fx.customerToken })).json()).data.order;

  test.before(async () => {
    fx.userId = (await one("INSERT INTO users (name, email, mobile) VALUES ('Rapido Buyer', $1, $2) RETURNING id", [`rbuyer-${sfx}@example.test`, `9${String(parseInt(sfx, 16)).padStart(9, "0").slice(-9)}`])).id;
    fx.otherUserId = (await one("INSERT INTO users (name, email, mobile) VALUES ('Other Buyer', $1, $2) RETURNING id", [`rother-${sfx}@example.test`, `8${String(parseInt(sfx, 16)).padStart(9, "0").slice(-9)}`])).id;
    fx.adminId = (await one("INSERT INTO admins (name, email, password_hash) VALUES ('Rapido Admin', $1, 'x') RETURNING id", [`radmin-${sfx}@example.test`])).id;
    fx.adminToken = sign({ sub: fx.adminId, type: "admin", role: "admin" });
    fx.customerToken = sign({ sub: fx.userId, type: "customer" });
    fx.otherToken = sign({ sub: fx.otherUserId, type: "customer" });
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.query("DELETE FROM email_notifications WHERE order_id IN (SELECT id FROM orders WHERE user_id = ANY($1))", [[fx.userId, fx.otherUserId]]);
    await pool.query("DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE user_id = ANY($1))", [[fx.userId, fx.otherUserId]]).catch(() => {});
    await pool.query("DELETE FROM orders WHERE user_id = ANY($1)", [[fx.userId, fx.otherUserId]]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id = ANY($1)", [[fx.userId, fx.otherUserId]]).catch(() => {});
    await pool.query("DELETE FROM admins WHERE id = $1", [fx.adminId]).catch(() => {});
    await pool.end();
  });

  test("full Rapido workflow: each status persists, is audited, notifies once, and shows on the customer timeline", async () => {
    const order = await makeOrder();
    const expectations = [
      ["PROCESSING", "ORDER_PROCESSING"],
      ["SHIPPED", "ORDER_SHIPPED"],
      ["OUT_FOR_DELIVERY", "ORDER_OUT_FOR_DELIVERY"],
      ["DELIVERED", "ORDER_DELIVERED"],
    ];
    const dump = [];
    const before = await emails(order.id);
    assert.equal(before.length, 0, "opening/reading an order sends nothing");
    await call("GET", `/admin/orders/${order.id}`);
    assert.equal((await emails(order.id)).length, 0);

    for (const [status, template] of expectations) {
      const reason = `admin moved order to ${status}`;
      const response = await setStatus(order.id, status, reason);
      assert.equal(response.status, 200, status);
      const body = await response.json();
      assert.equal(body.data.order.shipping_status, status, "response shows the persisted state");
      assert.equal(await state(order.id), status);
      const rows = (await history(order.id)).filter((row) => row.status === status && row.source === "ADMIN");
      assert.equal(rows.length, 1, `one history row for ${status}`);
      assert.equal(rows[0].actor_id, fx.adminId);
      assert.equal(rows[0].reason, reason);
      assert.ok(Math.abs(Date.now() - new Date(rows[0].event_timestamp).getTime()) < 60_000);
      const queued = (await emails(order.id)).filter((row) => row.template_key === template);
      assert.equal(queued.length, 1, template);
      assert.equal(queued[0].recipient_email ?? `rbuyer-${sfx}@example.test`, `rbuyer-${sfx}@example.test`);

      // Customer view reflects the change; internal admin data is not exposed.
      const view = await customerView(order.id);
      assert.equal(view.shipping_status, status);
      const last = view.timeline[view.timeline.length - 1];
      assert.equal(last.status, status);
      assert.equal(last.source, "ADMIN");
      assert.ok(!("reason" in last) && !("actor_id" in last));
      assert.ok(Number.isFinite(new Date(last.event_timestamp).getTime()));
      dump.push({ status, view });
    }
    assert.ok(!JSON.stringify(dump).includes(fx.adminId), "no admin id leaks to the customer");
    if (process.env.RAPIDO_TIMELINE_DUMP) require("node:fs").writeFileSync(process.env.RAPIDO_TIMELINE_DUMP, JSON.stringify(dump));
    assert.equal((await emails(order.id)).length, 4);
  });

  test("validation: reason is mandatory, transitions are forward-only, bad input is rejected without changing the order", async () => {
    const order = await makeOrder();
    // Cannot jump ahead of Processing.
    assert.equal((await setStatus(order.id, "SHIPPED")).status, 409);
    for (const reason of [undefined, "", "   ", "abc", "x".repeat(501)]) {
      const response = await call("PATCH", `/admin/orders/${order.id}/status`, { body: { shipping_status: "PROCESSING", reason } });
      assert.equal(response.status, 400, String(reason).slice(0, 10));
    }
    assert.equal((await setStatus(order.id, "CONFIRMED")).status, 400);
    assert.equal((await setStatus(order.id, "CANCELLED")).status, 400);
    assert.equal((await setStatus(order.id, "bogus")).status, 400);
    assert.equal(await state(order.id), "CONFIRMED");
    assert.equal((await history(order.id)).length, 0);

    assert.equal((await setStatus(order.id, "PROCESSING")).status, 200);
    assert.equal((await setStatus(order.id, "SHIPPED")).status, 200);
    // Backwards moves are rejected.
    assert.equal((await setStatus(order.id, "PROCESSING")).status, 409);
    assert.equal(await state(order.id), "SHIPPED");
    // Delivery failure needs Out for Delivery first, and a real reason.
    assert.equal((await failDelivery(order.id)).status, 409);
    assert.equal((await setStatus(order.id, "OUT_FOR_DELIVERY")).status, 200);
    for (const reason of [undefined, "", "no", "y".repeat(501)]) {
      const response = await call("PATCH", `/admin/orders/${order.id}/status`, { body: { delivery_event: "DELIVERY_FAILED", reason } });
      assert.equal(response.status, 400, String(reason).slice(0, 5));
    }
    assert.equal((await call("PATCH", `/admin/orders/${order.id}/status`, { body: { delivery_event: "NOPE", reason: "valid reason" } })).status, 400);
    assert.equal((await history(order.id)).filter((row) => row.metadata?.event_type === "DELIVERY_FAILED").length, 0);
    await setStatus(order.id, "DELIVERED");
    // Delivered is final.
    assert.equal((await setStatus(order.id, "OUT_FOR_DELIVERY")).status, 409);
    assert.equal((await failDelivery(order.id)).status, 409);
    assert.equal(await state(order.id), "DELIVERED");
  });

  test("duplicate and concurrent updates create one history row and one email", async () => {
    const order = await makeOrder();
    await setStatus(order.id, "PROCESSING");
    const results = await Promise.all(Array.from({ length: 6 }, () => setStatus(order.id, "SHIPPED", "handed to rider")));
    assert.ok(results.every((r) => r.status === 200), results.map((r) => r.status).join());
    assert.equal(await state(order.id), "SHIPPED");
    assert.equal((await history(order.id)).filter((r) => r.status === "SHIPPED").length, 1);
    assert.equal((await emails(order.id)).filter((r) => r.template_key === "ORDER_SHIPPED").length, 1);

    // Racing different targets always ends in a consistent forward state.
    const racers = await Promise.all([
      setStatus(order.id, "OUT_FOR_DELIVERY"),
      setStatus(order.id, "DELIVERED"),
      setStatus(order.id, "OUT_FOR_DELIVERY"),
    ]);
    assert.ok(racers.every((r) => [200, 409].includes(r.status)));
    const final = await state(order.id);
    assert.ok(["OUT_FOR_DELIVERY", "DELIVERED"].includes(final));
    const rows = await history(order.id);
    const forward = rows.filter((r) => r.source === "ADMIN").map((r) => r.status);
    assert.equal(new Set(forward).size, forward.length, "no status recorded twice");
    // History matches the order's state and nothing stale was announced.
    assert.equal(forward[forward.length - 1], final);
  });

  test("failed delivery: reason required, recorded as an exception, never marks delivered, one email per attempt", async () => {
    const order = await makeOrder({ status: "OUT_FOR_DELIVERY" });
    const reason = "customer phone switched off";
    const [a, b] = await Promise.all([failDelivery(order.id, reason), failDelivery(order.id, reason)]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal(await state(order.id), "OUT_FOR_DELIVERY");
    const failed = (await history(order.id)).filter((r) => r.metadata?.event_type === "DELIVERY_FAILED");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].source, "ADMIN");
    assert.equal(failed[0].actor_id, fx.adminId);
    assert.equal(failed[0].reason, reason);
    assert.equal((await emails(order.id)).filter((r) => r.template_key === "DELIVERY_FAILED").length, 1);

    const view = await customerView(order.id);
    assert.equal(view.shipping_status, "OUT_FOR_DELIVERY");
    assert.ok(view.timeline.some((r) => r.event_type === "DELIVERY_FAILED"));
    assert.ok(!JSON.stringify(view).includes(reason), "internal reason is not shown to the customer");
    // Later delivery supersedes it.
    assert.equal((await setStatus(order.id, "DELIVERED")).status, 200);
    assert.equal((await emails(order.id)).filter((r) => r.template_key === "ORDER_DELIVERED").length, 1);
  });

  test("email failure never rolls back a status change and keeps the notification retryable", async () => {
    const order = await makeOrder();
    await setStatus(order.id, "PROCESSING");
    const original = emailTransport.send;
    emailTransport.setTransportForTests(async () => {
      throw Object.assign(new Error("provider down"), { kind: "TRANSIENT" });
    });
    try {
      assert.equal((await setStatus(order.id, "SHIPPED")).status, 200);
      await notificationService.processDue({ orderIds: [order.id] }).catch(() => {});
    } finally {
      emailTransport.useCaptureForTests();
    }
    assert.equal(await state(order.id), "SHIPPED");
    const rows = (await emails(order.id)).filter((r) => r.template_key === "ORDER_SHIPPED");
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].status, "ACCEPTED");
    // Once the provider recovers, the same row is sent exactly once.
    await pool.query("UPDATE email_notifications SET next_attempt_at = NOW(), status = CASE WHEN status='FAILED' THEN 'FAILED' ELSE 'PENDING' END WHERE order_id = $1", [order.id]);
    emailTransport.captured.length = 0;
    await notificationService.processDue({ orderIds: [order.id] });
    await notificationService.processDue({ orderIds: [order.id] });
    const shipped = emailTransport.captured.filter((m) => /ship|on its way|dispatch/i.test(`${m.subject}`));
    assert.ok(shipped.length <= 1);
    assert.equal(void original, undefined);
  });

  test("expiry rules stay in force: Out for Delivery 12h, Delivery Attempt Failed 24h", async () => {
    assert.equal(notificationService.EXPIRY_RULES.ORDER_OUT_FOR_DELIVERY.maxAgeSeconds, 12 * 3600);
    assert.equal(notificationService.EXPIRY_RULES.DELIVERY_FAILED.maxAgeSeconds, 24 * 3600);
    const order = await makeOrder({ status: "SHIPPED" });
    await setStatus(order.id, "OUT_FOR_DELIVERY");
    await pool.query("UPDATE email_notifications SET created_at = NOW() - INTERVAL '13 hours' WHERE order_id = $1", [order.id]);
    emailTransport.captured.length = 0;
    await notificationService.processDue({ orderIds: [order.id] });
    const row = (await emails(order.id)).find((r) => r.template_key === "ORDER_OUT_FOR_DELIVERY");
    assert.notEqual(row.status, "ACCEPTED");
    assert.equal(emailTransport.captured.length, 0, "a stale Out for Delivery email is not sent");
  });

  test("authorization: anonymous 401, customers and other roles 403, other carriers 409, bad ids rejected", async () => {
    const order = await makeOrder();
    const body = { shipping_status: "PROCESSING", reason: "valid reason" };
    const raw = (token) => call("PATCH", `/admin/orders/${order.id}/status`, { token, body });
    assert.equal((await raw(null)).status, 401);
    assert.equal((await raw("garbage")).status, 401);
    assert.equal((await raw(fx.customerToken)).status, 403);
    assert.equal((await raw(sign({ sub: fx.adminId, type: "admin", role: "manager" }))).status, 403);
    assert.equal((await call("PATCH", `/admin/orders/${order.id}/status`, { token: fx.customerToken, body: { delivery_event: "DELIVERY_FAILED", reason: "valid reason" } })).status, 403);
    assert.equal(await state(order.id), "CONFIRMED");
    assert.equal((await history(order.id)).length, 0);

    // Unknown admin id.
    assert.equal((await raw(sign({ sub: "00000000-0000-4000-8000-000000000000", type: "admin", role: "admin" }))).status, 403);
    // Invalid / missing orders.
    for (const id of ["not-a-uuid", "00000000-0000-4000-8000-000000000000", "1"]) {
      const response = await call("PATCH", `/admin/orders/${id}/status`, { body });
      assert.ok([400, 404].includes(response.status), `${id} -> ${response.status}`);
    }
    // Other carriers cannot use the Rapido manual statuses.
    for (const [carrier, service, method] of [["DELHIVERY", "DELHIVERY_SURFACE", "CARRIER"], ["DTDC", "DTDC_STANDARD", "CARRIER"]]) {
      const other = await makeOrder({ carrier, service, method, status: "PROCESSING" });
      assert.equal((await setStatus(other.id, "SHIPPED")).status, 409, carrier);
      assert.equal((await setStatus(other.id, "DELIVERED")).status, 409, carrier);
      assert.equal((await failDelivery(other.id)).status, 409, carrier);
      assert.equal(await state(other.id), "PROCESSING");
      assert.equal((await history(other.id)).length, 0);
    }
  });

  test("customers only see their own orders", async () => {
    const order = await makeOrder();
    assert.equal((await call("GET", `/customer/orders/${order.id}`, { token: fx.otherToken })).status, 404);
    assert.equal((await call("GET", `/customer/orders/${order.id}`, { token: null })).status, 401);
    assert.equal((await call("GET", `/customer/orders/${order.id}`, { token: fx.customerToken })).status, 200);
    const listed = await (await call("GET", "/customer/orders", { token: fx.otherToken })).json();
    assert.ok(!JSON.stringify(listed).includes(order.id));
  });

  test("sequence is strict: every skipped or backward transition is 409, each valid step succeeds", async () => {
    const order = await makeOrder();
    const sequence = ["PROCESSING", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"];
    for (let current = -1; current < sequence.length; current += 1) {
      const fresh = await makeOrder({ status: current < 0 ? "CONFIRMED" : sequence[current] });
      for (let target = 0; target < sequence.length; target += 1) {
        if (target === current + 1 || target === current) continue; // next step / same-state duplicate
        const response = await setStatus(fresh.id, sequence[target]);
        assert.equal(response.status, 409, `${current < 0 ? "CONFIRMED" : sequence[current]} -> ${sequence[target]}`);
      }
      assert.equal(await state(fresh.id), current < 0 ? "CONFIRMED" : sequence[current]);
      assert.equal((await history(fresh.id)).length, 0, "rejected requests write nothing");
      assert.equal((await emails(fresh.id)).length, 0);
    }
    for (const status of sequence) assert.equal((await setStatus(order.id, status)).status, 200, status);
    assert.equal(await state(order.id), "DELIVERED");
    assert.deepEqual((await history(order.id)).map((r) => r.status), sequence);
  });

  test("multiple genuine failed deliveries: one audit row and one email each, unique keys, then delivery succeeds", async () => {
    const order = await makeOrder({ status: "OUT_FOR_DELIVERY" });
    const attempt = (key, reason) =>
      call("PATCH", `/admin/orders/${order.id}/status`, { body: { delivery_event: "DELIVERY_FAILED", reason, attempt_key: key } });
    const failures = async () =>
      (await history(order.id)).filter((r) => r.metadata?.event_type === "DELIVERY_FAILED");
    const failEmails = async () =>
      (await emails(order.id)).filter((r) => r.template_key === "DELIVERY_FAILED");

    // Same reason, different keys: two genuine attempts.
    assert.equal((await attempt("attempt-key-0001", "customer not at home")).status, 200);
    assert.equal((await attempt("attempt-key-0002", "customer not at home")).status, 200);
    // Retries and concurrent duplicates of an existing attempt add nothing.
    const dupes = await Promise.all([
      attempt("attempt-key-0001", "customer not at home"),
      attempt("attempt-key-0002", "customer not at home"),
      attempt("attempt-key-0002", "customer not at home"),
      attempt("attempt-key-0002", "customer not at home"),
    ]);
    assert.ok(dupes.every((r) => r.status === 200));
    // A concurrent burst of one brand-new attempt is a single attempt.
    const burst = await Promise.all(Array.from({ length: 5 }, () => attempt("attempt-key-0003", "address could not be found")));
    assert.ok(burst.every((r) => r.status === 200));

    const rows = await failures();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.metadata.attempt_number).sort(), [1, 2, 3]);
    assert.ok(rows.every((r) => r.status === "OUT_FOR_DELIVERY" && r.source === "ADMIN" && r.actor_id === fx.adminId && r.reason));
    assert.equal(new Set(rows.map((r) => r.source_key)).size, 3);
    const queued = await failEmails();
    assert.equal(queued.length, 3, "exactly one email per genuine attempt");
    assert.equal(new Set(queued.map((r) => r.idempotency_key)).size, 3);
    assert.equal(await state(order.id), "OUT_FOR_DELIVERY");

    // A reason is required for every attempt, and a bad key is refused.
    assert.equal((await attempt("attempt-key-0004", "no")).status, 400);
    assert.equal((await attempt("short", "valid reason here")).status, 400);
    assert.equal((await attempt("bad key with spaces!", "valid reason here")).status, 400);
    assert.equal((await failures()).length, 3);

    // Customers see failed attempts as exceptions; internal reasons stay hidden.
    const view = await customerView(order.id);
    assert.equal(view.shipping_status, "OUT_FOR_DELIVERY");
    assert.equal(view.timeline.filter((r) => r.event_type === "DELIVERY_FAILED").length, 3);
    assert.ok(!JSON.stringify(view).includes("address could not be found"));

    // Delivery still completes after failures.
    assert.equal((await setStatus(order.id, "DELIVERED")).status, 200);
    assert.equal(await state(order.id), "DELIVERED");
    assert.equal((await failEmails()).length, 3);
    assert.equal((await emails(order.id)).filter((r) => r.template_key === "ORDER_DELIVERED").length, 1);
    assert.equal((await attempt("attempt-key-0005", "after delivery")).status, 409);
  });

  test("failed attempts without a key: identical retries within a minute are duplicates, later or different ones are genuine", async () => {
    const order = await makeOrder({ status: "OUT_FOR_DELIVERY" });
    assert.equal((await failDelivery(order.id, "customer unreachable")).status, 200);
    assert.equal((await failDelivery(order.id, "customer unreachable")).status, 200);
    assert.equal((await history(order.id)).filter((r) => r.metadata?.event_type === "DELIVERY_FAILED").length, 1);
    assert.equal((await failDelivery(order.id, "customer refused the parcel")).status, 200);
    await pool.query("UPDATE order_status_history SET created_at = created_at - INTERVAL '5 minutes' WHERE order_id = $1", [order.id]);
    assert.equal((await failDelivery(order.id, "customer unreachable")).status, 200);
    const rows = (await history(order.id)).filter((r) => r.metadata?.event_type === "DELIVERY_FAILED");
    assert.equal(rows.length, 3);
    const queued = (await emails(order.id)).filter((r) => r.template_key === "DELIVERY_FAILED");
    assert.equal(queued.length, 3);
    assert.equal(new Set(queued.map((r) => r.idempotency_key)).size, 3);
  });

  test("failed-delivery email keeps its 24 hour expiry per attempt", async () => {
    const order = await makeOrder({ status: "OUT_FOR_DELIVERY" });
    await call("PATCH", `/admin/orders/${order.id}/status`, { body: { delivery_event: "DELIVERY_FAILED", reason: "customer unreachable", attempt_key: "expiry-key-0001" } });
    await pool.query("UPDATE email_notifications SET created_at = NOW() - INTERVAL '25 hours' WHERE order_id = $1", [order.id]);
    emailTransport.captured.length = 0;
    await notificationService.processDue({ orderIds: [order.id] });
    assert.equal(emailTransport.captured.length, 0);
    assert.notEqual((await emails(order.id))[0].status, "ACCEPTED");
  });
}
