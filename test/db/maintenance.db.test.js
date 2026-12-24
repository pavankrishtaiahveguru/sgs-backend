// Maintenance mode end to end on a THROWAWAY database (built from all migrations
// and dropped afterwards). Maintenance is a global switch, so it must never be
// toggled on a database other test files share. No real payment, email or courier
// call is made: the webhooks are hit unauthenticated and must reach their own
// handlers (and be rejected there), not the maintenance 503.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const test = require("node:test");

const root = path.resolve(__dirname, "../..");
const baseUrl = process.env.SGS_TEST_DATABASE_URL;

function safetyProblem() {
  if (!baseUrl) return "SGS_TEST_DATABASE_URL is not set";
  let target;
  try {
    target = new URL(baseUrl);
  } catch {
    return "SGS_TEST_DATABASE_URL is not a valid URL";
  }
  if (!/test|staging/i.test(target.pathname.slice(1))) return "database name must contain 'test' or 'staging'";
  if (!["127.0.0.1", "localhost", "::1"].includes(target.hostname)) return "temporary databases are only created on a local server";
  return null;
}

const problem = safetyProblem();
if (problem) {
  test("maintenance mode database tests", { skip: problem }, () => {});
} else {
  register();
}

function register() {
  const { Client } = require("pg");
  const sfx = randomBytes(4).toString("hex");
  const dbName = `sgs_test_maint_${sfx}`;
  const withDb = (name) => {
    const copy = new URL(baseUrl);
    copy.pathname = `/${name}`;
    return copy.toString();
  };
  const maintenanceClient = () => new Client({ connectionString: withDb("postgres") });
  const tempUrl = withDb(dbName);
  let pool;
  let server;
  let url;
  let adminToken;
  let customerToken;
  let adminId;
  const one = async (sql, v = []) => (await pool.query(sql, v)).rows[0];
  const call = (method, route, { token, body } = {}) =>
    fetch(`${url}${route}`, {
      method,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const settings = (extra = {}) => ({
    is_enabled: true,
    heading: "Back soon",
    message: "We are updating the store.",
    reopening_message: "",
    ...extra,
  });
  const put = (body, token = adminToken) => call("PUT", "/api/admin/maintenance", { token, body });
  const setMaintenance = async (on, extra) => {
    const response = await put(settings({ is_enabled: on, ...extra }));
    assert.equal(response.status, 200);
  };

  test.before(async () => {
    const admin = maintenanceClient();
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const env = { ...process.env, DATABASE_URL: tempUrl, DATABASE_SSL: "false" };
    delete env.SGS_TEST_DATABASE_URL;
    execFileSync(process.execPath, ["src/database/migrate.js"], { cwd: root, env, stdio: "pipe" });
    process.env.DATABASE_URL = tempUrl;
    process.env.DATABASE_SSL = "false";
    process.env.JWT_SECRET = process.env.JWT_SECRET || "x".repeat(40);
    process.env.RESEND_API_KEY = "";
    // Fake Razorpay credentials, set BEFORE the app loads so a developer's real keys
    // in .env can never be used. A signature check fails or passes locally; the
    // payment lookup that follows finds nothing, so no network call is ever made.
    process.env.RAZORPAY_KEY_ID = "rzp_test_fake_key";
    process.env.RAZORPAY_KEY_SECRET = "fake_secret_for_tests_only";
    process.env.RAZORPAY_WEBHOOK_SECRET = "fake_webhook_secret";
    pool = require("../../src/config/database");
    const { env: appEnv } = require("../../src/config/env");
    if (!appEnv.jwtSecret) appEnv.jwtSecret = process.env.JWT_SECRET;
    const jwt = require("jsonwebtoken");
    require("../../src/services/notificationService").setAutoProcessForTests(false);
    adminId = (await one("INSERT INTO admins (name,email,password_hash) VALUES ('Maint Admin',$1,'x') RETURNING id", [`mt-${sfx}@example.test`])).id;
    adminToken = jwt.sign({ sub: adminId, type: "admin", role: "admin" }, appEnv.jwtSecret);
    const customerId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Maint Buyer',$1,$2) RETURNING id", [`mb-${sfx}@example.test`, `8${String(parseInt(sfx, 16) % 1e8).padStart(8, "0")}0`])).id;
    customerToken = jwt.sign({ sub: customerId, type: "customer", role: "customer" }, appEnv.jwtSecret);
    const app = require("../../src/app");
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    url = `http://127.0.0.1:${server.address().port}`;
  });

  test.after(async () => {
    try {
      await new Promise((resolve) => server.close(resolve));
      await pool.end();
    } finally {
      const admin = maintenanceClient();
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  });

  test("a fresh database has exactly one settings row and maintenance is OFF", async () => {
    const rows = (await pool.query("SELECT * FROM maintenance_settings")).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].is_enabled, false);
    await assert.rejects(pool.query("INSERT INTO maintenance_settings (id) VALUES (2)"), /check/i);
    const response = await call("GET", "/api/maintenance");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.maintenance.enabled, false);
    assert.equal((await call("GET", "/api/products")).status, 200);
  });

  test("public endpoint exposes only customer-safe fields and is never cacheable", async () => {
    await setMaintenance(true, { reopening_message: "Expected back this evening" });
    const response = await call("GET", "/api/maintenance");
    assert.match(response.headers.get("cache-control"), /no-store/);
    const { data } = await response.json();
    assert.deepEqual(Object.keys(data.maintenance).sort(), ["enabled", "heading", "message", "reopening_message"]);
    assert.deepEqual(data.maintenance, {
      enabled: true, heading: "Back soon", message: "We are updating the store.", reopening_message: "Expected back this evening",
    });
    assert.ok(!JSON.stringify(data).includes(adminId));
    await setMaintenance(false);
  });

  test("while ON, customer-facing storefront APIs return 503 with no-store", async () => {
    await setMaintenance(true);
    const routes = [
      ["GET", "/api/products"], ["GET", "/api/categories"], ["GET", "/api/banners"],
      ["GET", "/api/instagram-reels"], ["GET", "/api/reviews"], ["GET", "/api/nested-subcategories"],
      ["POST", "/api/auth/customer/request-otp"], ["GET", "/api/guest/orders/x"], ["GET", "/api/customer/orders"],
      ["POST", "/api/returns/lookup"], ["GET", "/products"], ["GET", "/categories"], ["GET", "/auth/me"],
    ];
    for (const [method, route] of routes) {
      const response = await call(method, route, { body: method === "POST" ? {} : undefined });
      assert.equal(response.status, 503, `${method} ${route}`);
      assert.match(response.headers.get("cache-control"), /no-store/);
      const body = await response.json();
      assert.equal(body.success, false);
      assert.equal(body.maintenance, true);
      assert.equal(body.data.maintenance.heading, "Back soon");
    }
    await setMaintenance(false);
  });

  test("while ON, admin APIs, admin login, health, webhooks, cron and uploads are NOT blocked", async () => {
    await setMaintenance(true);
    const notBlocked = async (method, route, opts) => {
      const response = await call(method, route, opts);
      // A route may answer 503 for its own reasons (e.g. no webhook secret in tests);
      // what matters is that it is not the maintenance response.
      const body = await response.clone().json().catch(() => null);
      assert.notEqual(body?.maintenance, true, `${method} ${route} must not be blocked by maintenance`);
      return response;
    };
    assert.equal((await notBlocked("GET", "/api/health")).status, 200);
    assert.equal((await notBlocked("GET", "/api/maintenance")).status, 200);
    // Admin login reaches its own handler (bad credentials), not the maintenance 503.
    const login = await notBlocked("POST", "/api/admin/auth/login", { body: { email: "nobody@example.test", password: "wrong-password-1" } });
    assert.ok([400, 401, 403, 404, 422, 429].includes(login.status), `admin login status ${login.status}`);
    for (const route of ["/api/admin/orders", "/api/admin/dashboard/summary", "/api/admin/returns/policy"]) {
      const response = await notBlocked("GET", route, { token: adminToken });
      assert.notEqual(response.status, 401);
    }
    // Webhooks and cron are unauthenticated here, so each must reject the call itself.
    const razorpay = await notBlocked("POST", "/api/payments/razorpay/webhook", { body: { event: "payment.captured" } });
    assert.ok(razorpay.status >= 400, `razorpay webhook status ${razorpay.status}`);
    const delhivery = await notBlocked("POST", "/api/webhooks/delhivery/scan-push", { body: {} });
    assert.ok(delhivery.status >= 400, `delhivery webhook status ${delhivery.status}`);
    await notBlocked("GET", "/api/internal/notifications/process");
    // Payment verification completes a payment the customer already made.
    const verify = await notBlocked("POST", "/api/payments/razorpay/verify", { token: customerToken, body: {} });
    await notBlocked("GET", "/uploads/products/none.jpg");
    await setMaintenance(false);
  });

  test("Important Notices endpoints were removed (route not found, never a maintenance 503), admin APIs still authenticate", async () => {
    for (const on of [false, true]) {
      await setMaintenance(on);
      const publicRes = await call("GET", "/api/notices/active");
      assert.equal(publicRes.status, 404, `public notices, maintenance ${on}`);
      assert.equal(await isMaintenance(publicRes), false);
      for (const [method, route] of [["GET", "/api/admin/notices"], ["PUT", "/api/admin/notices"], ["PATCH", "/api/admin/notices/status"]]) {
        const res = await call(method, route, { token: adminToken, body: method === "GET" ? undefined : {} });
        assert.equal(res.status, 404, `${method} ${route}`);
        assert.match((await res.json()).message, /was not found/);
      }
      assert.equal((await call("GET", "/api/admin/notices")).status, 401, "unauthenticated admin calls still stop at authentication");
      assert.equal((await call("GET", "/api/admin/maintenance", { token: adminToken })).status, 200);
    }
    await setMaintenance(false);
  });

  test("turning maintenance off restores the storefront on the very next request", async () => {
    await setMaintenance(true);
    assert.equal((await call("GET", "/api/products")).status, 503);
    await setMaintenance(false);
    assert.equal((await call("GET", "/api/products")).status, 200);
    assert.equal((await call("GET", "/api/categories")).status, 200);
    await setMaintenance(true);
    assert.equal((await call("GET", "/api/products")).status, 503, "and back on, with no restart");
    await setMaintenance(false);
  });

  test("a change made directly in the database applies at once (no cache)", async () => {
    await pool.query("UPDATE maintenance_settings SET is_enabled = TRUE WHERE id = 1");
    assert.equal((await call("GET", "/api/products")).status, 503);
    await pool.query("UPDATE maintenance_settings SET is_enabled = FALSE WHERE id = 1");
    assert.equal((await call("GET", "/api/products")).status, 200);
  });

  test("admin settings endpoints require an authenticated admin", async () => {
    for (const method of ["GET", "PUT"]) {
      const none = await call(method, "/api/admin/maintenance", { body: method === "PUT" ? settings() : undefined });
      assert.equal(none.status, 401);
      const customer = await call(method, "/api/admin/maintenance", { token: customerToken, body: method === "PUT" ? settings() : undefined });
      assert.equal(customer.status, 403);
    }
    const forged = await call("GET", "/api/admin/maintenance", { token: "not-a-token" });
    assert.equal(forged.status, 401);
    assert.equal((await one("SELECT is_enabled FROM maintenance_settings")).is_enabled, false, "rejected calls change nothing");
  });

  test("saving validates input, persists, trims, and records who changed it", async () => {
    const bad = [
      { ...settings(), heading: "" },
      { ...settings(), heading: "x".repeat(121) },
      { ...settings(), message: "   " },
      { ...settings(), message: "x".repeat(601) },
      { ...settings(), reopening_message: "x".repeat(201) },
      { ...settings(), is_enabled: "yes" },
      { heading: "h", message: "m" },
      { ...settings(), extra_field: 1 },
    ];
    for (const body of bad) assert.equal((await put(body)).status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal((await one("SELECT is_enabled FROM maintenance_settings")).is_enabled, false);

    const ok = await put(settings({ is_enabled: true, heading: "  Spring refresh  ", message: " Back soon. ", reopening_message: "  Tomorrow morning  " }));
    assert.equal(ok.status, 200);
    const { data } = await ok.json();
    assert.equal(data.maintenance.is_enabled, true);
    const row = await one("SELECT * FROM maintenance_settings");
    assert.equal(row.heading, "Spring refresh");
    assert.equal(row.message, "Back soon.");
    assert.equal(row.reopening_message, "Tomorrow morning");
    assert.equal(row.updated_by, adminId);

    const get = await (await call("GET", "/api/admin/maintenance", { token: adminToken })).json();
    assert.equal(get.data.maintenance.heading, "Spring refresh");
    assert.equal(get.data.maintenance.history[0].changed_by_name, "Maint Admin");
    assert.equal(get.data.maintenance.history[0].is_enabled, true);
    assert.equal(get.data.maintenance.history[0].was_enabled, false);

    const empty = await put(settings({ is_enabled: false, reopening_message: "" }));
    assert.equal(empty.status, 200);
    assert.equal((await one("SELECT reopening_message FROM maintenance_settings")).reopening_message, null);
    const audit = (await pool.query("SELECT was_enabled, is_enabled FROM maintenance_audit ORDER BY id")).rows;
    assert.deepEqual(audit.slice(-2).map((r) => [r.was_enabled, r.is_enabled]), [[false, true], [true, false]]);
  });

  test("the public response never leaks admin or audit information", async () => {
    await setMaintenance(true);
    const text = await (await call("GET", "/api/maintenance")).text();
    for (const secret of [adminId, "Maint Admin", "updated_by", "history", "changed_by"]) assert.ok(!text.includes(secret), secret);
    const blocked = await (await call("GET", "/api/products")).text();
    for (const secret of [adminId, "Maint Admin", "updated_by", "history"]) assert.ok(!blocked.includes(secret), secret);
    await setMaintenance(false);
  });

  const captureLogs = async (fn) => {
    const original = console.error;
    const lines = [];
    console.error = (...args) => lines.push(args.map(String).join(" "));
    try {
      await fn();
    } finally {
      console.error = original;
    }
    return lines.filter((line) => line.startsWith("{")).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  };
  const auditCount = async () => Number((await one("SELECT COUNT(*) AS n FROM maintenance_audit")).n);

  // ---- guest payment verification stays reachable -------------------------------
  const { createHmac } = require("node:crypto");
  const razorpayBody = (valid) => {
    const orderId = `order_${sfx}`;
    const paymentId = `pay_${sfx}`;
    const signature = valid
      ? createHmac("sha256", "fake_secret_for_tests_only").update(`${orderId}|${paymentId}`).digest("hex")
      : "0".repeat(64);
    return { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature };
  };
  const isMaintenance = async (response) => (await response.clone().json().catch(() => ({}))).maintenance === true;

  test("guest payment verification bypasses maintenance on BOTH exact paths, and its own checks still run", async () => {
    await setMaintenance(true);
    const guestHeaders = { "x-guest-order-token": "ab".repeat(32) };
    const post = (route, body) => fetch(`${url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...guestHeaders }, body: JSON.stringify(body) });
    for (const route of ["/api/guest/payments/razorpay/verify", "/guest/payments/razorpay/verify"]) {
      // Not the maintenance 503, and the existing signature check rejects a bad signature.
      const bad = await post(route, razorpayBody(false));
      assert.equal(await isMaintenance(bad), false, route);
      assert.equal(bad.status, 400, route);
      assert.match((await bad.json()).message, /signature verification failed/i);
      // A correct signature gets past that check and reaches the existing payment
      // lookup, which finds no such payment (no ownership bypass, no gateway call).
      const good = await post(route, razorpayBody(true));
      assert.equal(await isMaintenance(good), false, route);
      assert.equal(good.status, 404, route);
      assert.match((await good.json()).message, /payment record was not found/i);
    }
    // Trailing slash and letter case reach the same route in Express, so they are exempt too.
    for (const route of ["/api/guest/payments/razorpay/verify/", "/API/Guest/Payments/Razorpay/Verify"]) {
      assert.equal(await isMaintenance(await post(route, razorpayBody(false))), false, route);
    }
    // Validation of the body is still the route's own.
    const invalid = await post("/api/guest/payments/razorpay/verify", {});
    assert.equal(invalid.status, 400);
    assert.equal(await isMaintenance(invalid), false);
    await setMaintenance(false);
  });

  test("every other guest API is still blocked, including look-alike paths and other methods", async () => {
    await setMaintenance(true);
    const blocked = [
      ["POST", "/api/guest/checkout/quote"], ["POST", "/api/guest/orders"], ["POST", "/api/guest/logout"],
      ["GET", "/api/guest/orders/abc"], ["GET", "/api/guest/orders/abc/invoice"], ["GET", "/guest/orders/abc"],
      ["GET", "/api/guest/payments/razorpay/verify"],            // wrong method
      ["PUT", "/api/guest/payments/razorpay/verify"],
      ["POST", "/api/guest/payments/razorpay/verify-extra"],     // look-alikes
      ["POST", "/api/guest/payments/razorpay/verify/x"],
      ["POST", "/api/guest/orders/payments/razorpay/verify"],
      ["POST", "/api/guest/payments/razorpay"],
      ["POST", "/api/guest/payments/razorpay/verify/../orders"],
    ];
    for (const [method, route] of blocked) {
      const response = await fetch(`${url}${route}`, { method, headers: { "Content-Type": "application/json" }, body: method === "GET" ? undefined : "{}" });
      assert.equal(response.status, 503, `${method} ${route}`);
      assert.equal(await isMaintenance(response), true, `${method} ${route}`);
    }
    // A query string does not turn another route into the exempt one.
    const withQuery = await fetch(`${url}/api/guest/orders/abc?x=/api/guest/payments/razorpay/verify`);
    assert.equal(withQuery.status, 503);
    await setMaintenance(false);
  });

  test("signed-in customer payment verification stays reachable and keeps its signature check", async () => {
    await setMaintenance(true);
    const post = (body) => call("POST", "/api/payments/razorpay/verify", { token: customerToken, body });
    const bad = await post(razorpayBody(false));
    assert.equal(await isMaintenance(bad), false);
    assert.equal(bad.status, 400);
    const good = await post(razorpayBody(true));
    assert.equal(await isMaintenance(good), false);
    assert.equal(good.status, 404, "passes the signature check, then the existing payment lookup finds nothing");
    assert.equal((await call("POST", "/api/payments/razorpay/verify", { body: razorpayBody(true) })).status, 401, "still needs sign-in");
    // The webhook keeps rejecting an unsigned call itself.
    const hook = await call("POST", "/api/payments/razorpay/webhook", { body: { event: "payment.captured" } });
    assert.equal(await isMaintenance(hook), false);
    assert.equal(hook.status, 400);
    await setMaintenance(false);
  });

  // ---- audit ---------------------------------------------------------------------
  test("audit records the admin and the previous and new values; unchanged saves add nothing", async () => {
    // A row written before migration 055 must survive untouched.
    await pool.query(
      `INSERT INTO maintenance_audit (changed_by_name, was_enabled, is_enabled, heading, message) VALUES ('Legacy Admin', FALSE, FALSE, 'Legacy heading', 'Legacy message')`,
    );
    await setMaintenance(false, { heading: "Audit base", message: "Base message", reopening_message: "" });
    const base = await auditCount();
    const stamp = (await one("SELECT updated_at FROM maintenance_settings")).updated_at.toISOString();

    const same = await put(settings({ is_enabled: false, heading: "Audit base", message: "Base message", reopening_message: "" }));
    assert.equal(same.status, 200);
    const sameBody = await same.json();
    assert.equal(sameBody.data.maintenance.changed, false);
    assert.equal(await auditCount(), base, "unchanged save: no audit row");
    assert.equal((await one("SELECT updated_at FROM maintenance_settings")).updated_at.toISOString(), stamp, "and nothing rewritten");
    // Whitespace-only differences are not a change either (the API trims).
    await put(settings({ is_enabled: false, heading: "  Audit base ", message: "Base message  ", reopening_message: "  " }));
    assert.equal(await auditCount(), base);

    const changed = await put(settings({ is_enabled: true, heading: "Audit new", message: "Base message", reopening_message: "Tonight" }));
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).data.maintenance.changed, true);
    assert.equal(await auditCount(), base + 1);
    const row = await one("SELECT * FROM maintenance_audit ORDER BY id DESC LIMIT 1");
    assert.equal(row.changed_by, adminId);
    assert.equal(row.changed_by_name, "Maint Admin");
    assert.equal(row.was_enabled, false);
    assert.equal(row.is_enabled, true);
    assert.equal(row.previous_heading, "Audit base");
    assert.equal(row.heading, "Audit new");
    assert.equal(row.previous_message, "Base message");
    assert.equal(row.message, "Base message");
    assert.equal(row.previous_reopening_message, null);
    assert.equal(row.reopening_message, "Tonight");

    const legacy = await one("SELECT * FROM maintenance_audit WHERE changed_by_name = 'Legacy Admin'");
    assert.equal(legacy.heading, "Legacy heading");
    assert.equal(legacy.previous_heading, null, "older rows keep NULL = not recorded");
    const list = (await (await call("GET", "/api/admin/maintenance", { token: adminToken })).json()).data.maintenance;
    assert.equal(list.history_error, false);
    assert.equal(list.history[0].previous_heading, "Audit base");
    assert.equal(list.history[0].heading, "Audit new");
    await setMaintenance(false);
  });

  test("a failed settings write rolls back both the settings and the audit entry", async () => {
    const before = await auditCount();
    const settingsBefore = JSON.stringify(await one("SELECT * FROM maintenance_settings"));
    await pool.query("ALTER TABLE maintenance_audit ADD CONSTRAINT mt_test_fail CHECK (heading <> 'FORCE FAIL')");
    try {
      const response = await put(settings({ is_enabled: true, heading: "FORCE FAIL" }));
      assert.equal(response.status, 500);
    } finally {
      await pool.query("ALTER TABLE maintenance_audit DROP CONSTRAINT mt_test_fail");
    }
    assert.equal(await auditCount(), before);
    assert.equal(JSON.stringify(await one("SELECT * FROM maintenance_settings")), settingsBefore, "settings unchanged");
  });

  test("audit-history read failures are logged and reported, not swallowed", async () => {
    const repo = require("../../src/repositories/maintenanceRepository");
    const original = repo.listAudit;
    repo.listAudit = async () => { throw Object.assign(new Error("audit exploded"), { code: "XX000" }); };
    let response;
    const logs = await captureLogs(async () => {
      response = await call("GET", "/api/admin/maintenance", { token: adminToken });
    });
    repo.listAudit = original;
    assert.equal(response.status, 200, "current settings still load");
    const data = (await response.json()).data.maintenance;
    assert.equal(data.history_error, true);
    assert.deepEqual(data.history, []);
    assert.ok(data.heading, "settings are real, not defaults");
    const entry = logs.find((l) => l.event === "maintenance_audit_read_failed");
    assert.ok(entry, "failure was logged");
    assert.equal(entry.code, "XX000");
  });

  // ---- missing migrations ----------------------------------------------------------
  test("a database missing migration 055 is reported, not saved to, and the storefront is unaffected", async () => {
    const sql055 = require("node:fs").readFileSync(path.join(root, "src/database/migrations/055_maintenance_audit_previous_values.sql"), "utf8");
    await pool.query("ALTER TABLE maintenance_audit DROP COLUMN previous_heading, DROP COLUMN previous_message, DROP COLUMN previous_reopening_message");
    try {
      const get = await call("GET", "/api/admin/maintenance", { token: adminToken });
      assert.equal(get.status, 503);
      const body = await get.json();
      assert.match(body.message, /migration not applied\. Run migration 055/);
      assert.equal(body.errors[0].code, "MAINTENANCE_MIGRATION_MISSING");
      const before = JSON.stringify(await one("SELECT * FROM maintenance_settings"));
      assert.equal((await put(settings({ is_enabled: true, heading: "Should not save" }))).status, 503);
      assert.equal(JSON.stringify(await one("SELECT * FROM maintenance_settings")), before, "nothing was saved");
      assert.equal((await call("GET", "/api/products")).status, 200);
    } finally {
      await pool.query(sql055);
    }
    assert.equal((await call("GET", "/api/admin/maintenance", { token: adminToken })).status, 200, "recovers once 055 exists");
  });

  test("migrations 054 and 055 are re-runnable", async () => {
    const fs = require("node:fs");
    for (const file of ["054_maintenance_mode.sql", "055_maintenance_audit_previous_values.sql"]) {
      await pool.query(fs.readFileSync(path.join(root, "src/database/migrations", file), "utf8"));
    }
    assert.equal((await pool.query("SELECT * FROM maintenance_settings")).rowCount, 1);
    await setMaintenance(false);
  });

  test("a database without migration 054: admin sees a clear error (never OFF), storefront stays open, problem is logged without credentials", async () => {
    const service = require("../../src/services/maintenanceService");
    service.resetMissingMigrationLogThrottle();
    await pool.query("DROP TABLE maintenance_audit; DROP TABLE maintenance_settings;");
    let adminGet; let adminPut; let publicGet; let products;
    const logs = await captureLogs(async () => {
      adminGet = await call("GET", "/api/admin/maintenance", { token: adminToken });
      adminPut = await put(settings({ is_enabled: true }));
      publicGet = await call("GET", "/api/maintenance");
      products = await call("GET", "/api/products");
    });
    assert.equal(adminGet.status, 503, "not a 200 with OFF defaults");
    const getBody = await adminGet.json();
    assert.equal(getBody.success, false);
    assert.equal(getBody.message, "Maintenance Mode migration not applied. Run migration 054 before using this feature.");
    assert.equal(getBody.errors[0].code, "MAINTENANCE_MIGRATION_MISSING");
    assert.equal(getBody.errors[0].migration, "054");
    assert.equal(adminPut.status, 503, "saves are refused until the migration exists");
    // Customers: the storefront must keep working, and maintenance reads as OFF there only.
    assert.equal(products.status, 200);
    assert.equal((await publicGet.json()).data.maintenance.enabled, false);
    const entries = logs.filter((l) => l.event === "maintenance_migration_missing");
    assert.ok(entries.length >= 1, "missing migration is logged");
    assert.equal(entries[0].migration, "054");
    assert.match(entries[0].detail, /maintenance_settings/);
    const text = JSON.stringify(logs);
    for (const secret of [tempUrl, "postgres://", process.env.JWT_SECRET]) assert.ok(!text.includes(secret), "no credentials in logs");
    assert.ok(entries.length <= 1, "the log line is throttled, not one per request");
  });
}
