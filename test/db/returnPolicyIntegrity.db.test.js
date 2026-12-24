// Policy version integrity: one current version, atomic and concurrency-safe
// publishing, immutable history, read-only admin history endpoints.
//
// Publishing changes the "current" policy, which every other database test file
// shares, so this file builds its OWN throwaway database on the test server and
// drops it afterwards. It never touches the shared test database or any other.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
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
  test("return policy integrity database tests", { skip: problem }, () => {});
} else {
  register();
}

function register() {
  const { Client } = require("pg");
  const sfx = randomBytes(4).toString("hex");
  const dbName = `sgs_test_policy_${sfx}`;
  const u = new URL(baseUrl);
  const withDb = (name) => {
    const copy = new URL(baseUrl);
    copy.pathname = `/${name}`;
    return copy.toString();
  };
  const maintenance = () => new Client({ connectionString: withDb("postgres") });
  const tempUrl = withDb(dbName);
  const fx = {};
  const mobile = `8${String(parseInt(sfx, 16) % 1e8).padStart(8, "0")}0`;
  let pool;
  let svc;
  let repo;
  const one = async (sql, v = []) => (await pool.query(sql, v)).rows[0];
  const rows = async (sql, v = []) => (await pool.query(sql, v)).rows;

  const body = (extra = {}) => ({
    is_published: false, policy_text: `Policy ${sfx}`, return_window_days: 7, exchange_window_days: 7,
    refund_includes_shipping: null, reverse_shipping_payer: null, exchange_price_difference_mode: null,
    excluded_notes: "- excl", ...extra,
  });
  const publish = (extra = {}) => svc.savePolicy(body({ is_published: true, ...extra }), fx.adminId);
  const draft = (extra = {}) => svc.savePolicy(body(extra), fx.adminId);
  const published = () => rows("SELECT * FROM return_policies WHERE is_published");
  const frozen = async (version) =>
    JSON.stringify(await one("SELECT id, version, policy_text, return_window_days, exchange_window_days, excluded_notes, created_at, published_at FROM return_policies WHERE version = $1", [version]));
  const rejects = (promise, pattern) => assert.rejects(promise, (e) => (pattern ? pattern.test(e.message) || pattern.test(String(e.code)) : true));

  test.before(async () => {
    const admin = maintenance();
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
    pool = require("../../src/config/database");
    svc = require("../../src/services/returnService");
    repo = require("../../src/repositories/returnRepository");
    require("../../src/services/notificationService").setAutoProcessForTests(false);
    require("../../src/services/emailTransport").useCaptureForTests();
    fx.adminId = (await one("INSERT INTO admins (name,email,password_hash) VALUES ('Policy Admin',$1,'x') RETURNING id", [`pi-${sfx}@example.test`])).id;
    fx.userId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Buyer',$1,$2) RETURNING id", [`pib-${sfx}@example.test`, mobile])).id;
    const cat = await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`PI ${sfx}`, `pi-${sfx}`]);
    fx.productId = (await one("INSERT INTO products (name, slug, sku, category_id, price, stock, active) VALUES ($1,$2,$3,$4,500,10,TRUE) RETURNING id",
      [`P ${sfx}`, `pi-p-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), cat.id])).id;
    fx.varId = (await one("INSERT INTO product_variants (product_id, variant_name, price, stock) VALUES ($1,'A',500,9) RETURNING id", [fx.productId])).id;
  });

  test.after(async () => {
    try {
      await pool.end();
    } finally {
      const admin = maintenance();
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  });

  test("first publish, then a draft: the draft never touches the published version", async () => {
    const v1 = await publish({ policy_text: "Version one text" });
    assert.equal(v1.version, 1);
    assert.equal(v1.is_published, true);
    const before = await frozen(1);
    const d = await draft({ policy_text: "A draft", return_window_days: 30 });
    assert.equal(d.is_published, false);
    assert.equal(d.published_at, null);
    assert.equal(d.version, 2, "a draft is a new version");
    assert.equal(await frozen(1), before, "published row is unchanged");
    assert.equal((await published()).length, 1);
    assert.equal((await repo.getPublishedPolicy()).version, 1);
  });

  test("publishing atomically unpublishes the previous version and keeps its content", async () => {
    const v1Before = await frozen(1);
    const v3 = await publish({ policy_text: "Version three text", return_window_days: 10 });
    assert.equal(v3.version, 3);
    const live = await published();
    assert.equal(live.length, 1, "exactly one published row");
    assert.equal(live[0].version, 3);
    assert.equal(await frozen(1), v1Before, "the old version's content and dates are unchanged");
    assert.equal((await one("SELECT is_published FROM return_policies WHERE version = 1")).is_published, false);
    const history = (await svc.getPolicyHistory()).versions;
    assert.deepEqual(history.map((h) => [h.version, h.status]), [[3, "PUBLISHED"], [2, "DRAFT"], [1, "SUPERSEDED"]]);
    assert.equal((await svc.getAdminPolicy()).published.version, 3);
  });

  test("concurrent publishes and drafts: unique versions, exactly one published, no errors", async () => {
    const before = (await one("SELECT MAX(version) AS v FROM return_policies")).v;
    const jobs = Array.from({ length: 16 }, (_, i) => (i % 4 === 3 ? draft({ policy_text: `concurrent draft ${i}` }) : publish({ policy_text: `concurrent publish ${i}` })));
    const results = await Promise.all(jobs);
    const versions = results.map((r) => r.version).sort((a, b) => a - b);
    assert.deepEqual(versions, Array.from({ length: 16 }, (_, i) => before + 1 + i), "no gaps, no duplicates");
    const live = await published();
    assert.equal(live.length, 1);
    const newestPublish = Math.max(...results.filter((r) => r.is_published).map((r) => r.version));
    assert.equal(live[0].version, newestPublish, "the last publish to commit is the current one");
    assert.equal((await repo.getPublishedPolicy()).version, newestPublish);
    for (const r of results.filter((x) => !x.is_published)) {
      const row = await one("SELECT is_published, published_at FROM return_policies WHERE version = $1", [r.version]);
      assert.deepEqual([row.is_published, row.published_at], [false, null], "drafts stay drafts");
    }
  });

  test("the database itself refuses a second published row, edits, re-publishing and deleting history", async () => {
    const current = await one("SELECT * FROM return_policies WHERE is_published");
    // a second published row, bypassing the application code
    const insertPublished = () => pool.query(
      `INSERT INTO return_policies (version, is_published, policy_text, published_at) VALUES ((SELECT MAX(version)+1 FROM return_policies), TRUE, 'x', NOW())`);
    await assert.rejects(insertPublished(), (e) => e.code === "23505");
    // two raw publishers racing with no application lock: the index lets only one win
    const racers = await Promise.allSettled([insertPublished(), insertPublished()]);
    assert.equal(racers.filter((r) => r.status === "fulfilled").length, 0, "a current version already exists");
    // content of any version is immutable
    await rejects(pool.query("UPDATE return_policies SET policy_text = 'changed' WHERE id = $1", [current.id]), /immutable|check/i);
    await rejects(pool.query("UPDATE return_policies SET return_window_days = 99 WHERE version = 1"), /immutable|check/i);
    await rejects(pool.query("UPDATE return_policies SET published_at = NOW() WHERE version = 1"), /immutable|check/i);
    // a superseded or draft version can never be published again
    await rejects(pool.query("UPDATE return_policies SET is_published = TRUE WHERE version = 1"), /cannot be published|check|unique|duplicate/i);
    await rejects(pool.query("UPDATE return_policies SET is_published = TRUE WHERE version = 2"), /cannot be published|check|unique|duplicate/i);
    // history cannot be deleted; a never-published draft can
    await rejects(pool.query("DELETE FROM return_policies WHERE version = 1"), /permanent history|check/i);
    await rejects(pool.query("DELETE FROM return_policies WHERE id = $1", [current.id]), /permanent history|check/i);
    const scratch = await draft({ policy_text: "throw-away draft" });
    assert.equal((await pool.query("DELETE FROM return_policies WHERE id = $1", [scratch.id])).rowCount, 1);
    // authors can still be removed: the FK clears created_by without tripping the guard
    const other = await one("INSERT INTO admins (name,email,password_hash) VALUES ('Temp',$1,'x') RETURNING id", [`tmp-${sfx}@example.test`]);
    const mine = await svc.savePolicy(body({ policy_text: "authored by temp" }), other.id);
    await pool.query("DELETE FROM admins WHERE id = $1", [other.id]);
    assert.equal((await one("SELECT created_by FROM return_policies WHERE id = $1", [mine.id])).created_by, null);
    assert.equal((await published()).length, 1);
  });

  test("migration 053 repairs a database that already has several published rows, without touching content", async () => {
    const sql = fs.readFileSync(path.join(root, "src/database/migrations/053_return_policy_integrity.sql"), "utf8");
    await pool.query("DROP INDEX return_policies_single_published_uidx");
    await pool.query("DROP TRIGGER return_policies_guard_trg ON return_policies");
    const max = (await one("SELECT MAX(version) AS v FROM return_policies")).v;
    for (let i = 1; i <= 3; i += 1) {
      await pool.query(
        "INSERT INTO return_policies (version, is_published, policy_text, published_at) VALUES ($1, TRUE, $2, NOW())", [max + i, `legacy published ${i}`]);
    }
    assert.ok((await published()).length >= 4, "legacy state: several published rows");
    const contentBefore = await rows("SELECT version, md5(policy_text||excluded_notes) AS h, published_at FROM return_policies ORDER BY version");
    await pool.query(sql);
    const live = await published();
    assert.equal(live.length, 1);
    assert.equal(live[0].version, max + 3, "the newest published version stays current");
    const contentAfter = await rows("SELECT version, md5(policy_text||excluded_notes) AS h, published_at FROM return_policies ORDER BY version");
    assert.deepEqual(contentAfter, contentBefore, "content and published_at are untouched; only the flag moved");
    await pool.query(sql); // re-running is harmless
    assert.equal((await published()).length, 1);
    await assert.rejects(pool.query("UPDATE return_policies SET policy_text = 'x' WHERE version = 1"), (e) => e.code === "23514");
  });

  test("request policy snapshots are unchanged by later drafts and publishes", async () => {
    await publish({ policy_text: "Snapshot era policy", return_window_days: 7 });
    const o = await one(`INSERT INTO orders (user_id, subtotal, discount, total_amount, payment_status, shipping_status, shipping_address)
       VALUES ($1,1000,0,1000,'PAID','DELIVERED','{"recipient_name":"T"}') RETURNING id, order_number`, [fx.userId]);
    const item = await one(`INSERT INTO order_items (order_id, product_id, variant_id, product_name, variant_name, sku, unit_price, quantity, line_total)
       VALUES ($1,$2,$3,'Item','A','SKU',500,2,1000) RETURNING id`, [o.id, fx.productId, fx.varId]);
    await pool.query("INSERT INTO order_status_history (order_id, status, source, description, event_timestamp) VALUES ($1,'DELIVERED','ADMIN','Delivered', NOW() - INTERVAL '1 hour')", [o.id]);
    await pool.query(`INSERT INTO payments (order_id, razorpay_order_id, razorpay_payment_id, amount, status, method, gateway_amount_paise, gateway_currency)
       VALUES ($1,$2,$3,1000,'CAPTURED','card',100000,'INR')`, [o.id, `order_${sfx}`, `pay_${sfx}`]);
    const lookup = await svc.lookupOrder({ orderNumber: o.order_number, contact: mobile });
    const request = await svc.submitRequest(lookup.token, {
      type: "RETURN", category: "CUSTOMER_RETURN", reason_code: "CHANGED_MIND", items: [{ order_item_id: item.id, quantity: 1 }],
    });
    const snap = async () => one("SELECT policy_id, policy_snapshot FROM return_requests WHERE id = $1", [request.id]);
    const before = await snap();
    assert.equal(before.policy_snapshot.policy_text, "Snapshot era policy");
    await draft({ policy_text: "later draft" });
    await publish({ policy_text: "much later policy", return_window_days: 2 });
    const after = await snap();
    assert.deepEqual(after, before, "policy_id and the stored snapshot are identical");
    assert.equal((await one("SELECT policy_text FROM return_policies WHERE id = $1", [before.policy_id])).policy_text, "Snapshot era policy");
    // and the historical row reports how many requests used it
    const v = (await svc.getPolicyHistory()).versions.find((h) => h.id === before.policy_id);
    assert.equal(v.status, "SUPERSEDED");
    assert.equal(v.request_count, 1);
  });

  test("HTTP: public API serves the single current version; history is admin-only and read-only", async () => {
    const app = require("../../src/app");
    const { env } = require("../../src/config/env");
    const jwt = require("jsonwebtoken");
    const server = await new Promise((resolve) => { const sv = app.listen(0, "127.0.0.1", () => resolve(sv)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const adminCookie = `sgs_admin_token=${jwt.sign({ sub: fx.adminId, type: "admin", role: "admin" }, env.jwtSecret)}`;
    const customerCookie = `sgs_auth_token=${jwt.sign({ sub: fx.userId, type: "customer" }, env.jwtSecret)}`;
    const call = (method, url, { cookie, body: payload } = {}) =>
      fetch(base + url, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: payload ? JSON.stringify(payload) : undefined });
    try {
      const pub = await (await call("GET", "/api/returns/policy")).json();
      const current = await one("SELECT version, policy_text FROM return_policies WHERE is_published");
      assert.equal(pub.data.policy.version, current.version);
      assert.equal(pub.data.policy.policy_text, current.policy_text);
      assert.ok(!JSON.stringify(pub).includes("created_by"), "no admin data on the public API");
      // authorization
      for (const url of ["/api/admin/returns/policy/versions", "/api/admin/returns/policy/versions/1"]) {
        assert.equal((await call("GET", url)).status, 401, `${url} needs a session`);
        assert.ok([401, 403].includes((await call("GET", url, { cookie: customerCookie })).status), `${url} refuses customers`);
      }
      // admin reads
      const list = await (await call("GET", "/api/admin/returns/policy/versions", { cookie: adminCookie })).json();
      assert.ok(list.data.versions.length >= 5);
      assert.equal(list.data.versions.filter((v) => v.status === "PUBLISHED").length, 1);
      assert.ok(list.data.versions.every((v, i, all) => i === 0 || all[i - 1].version > v.version), "newest first");
      assert.ok(list.data.versions.every((v) => !("policy_text" in v)), "list carries no content");
      const detail = await (await call("GET", `/api/admin/returns/policy/versions/${current.version}`, { cookie: adminCookie })).json();
      assert.equal(detail.data.policy.policy_text, current.policy_text);
      assert.equal(detail.data.policy.status, "PUBLISHED");
      assert.equal((await call("GET", "/api/admin/returns/policy/versions/99999", { cookie: adminCookie })).status, 404);
      assert.equal((await call("GET", "/api/admin/returns/policy/versions/abc", { cookie: adminCookie })).status, 400);
      // read-only: no route edits, deletes or republishes a historical version
      const before = await frozen(1);
      const countBefore = (await one("SELECT COUNT(*)::int AS n FROM return_policies")).n;
      for (const method of ["PUT", "PATCH", "DELETE", "POST"]) {
        const res = await call(method, "/api/admin/returns/policy/versions/1", { cookie: adminCookie, body: { policy_text: "hacked", is_published: true } });
        assert.ok([404, 405].includes(res.status), `${method} is not supported (${res.status})`);
      }
      assert.equal(await frozen(1), before);
      assert.equal((await one("SELECT COUNT(*)::int AS n FROM return_policies")).n, countBefore);
      assert.equal((await published()).length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
