// Database-backed tests for policy drafts and versions: saving a draft never
// changes the published policy or the policy snapshot stored on a request. Scratch/test DB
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
  test("return policy versioning database tests", { skip: problem }, () => {});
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
  notif.setAutoProcessForTests(false);
  transport.useCaptureForTests();

  const sfx = randomBytes(4).toString("hex");
  const mobile = `8${String(parseInt(sfx, 16) % 1e8).padStart(8, "0")}0`;
  const fx = {};
  const admin = {};
  const one = async (sql, v = []) => (await pool.query(sql, v)).rows[0];
  const draftBody = (extra = {}) => ({
    is_published: false, policy_text: `## Draft ${sfx}\n\n### Refund Policy\n- Draft-only line.`, return_window_days: 30,
    exchange_window_days: 30, refund_includes_shipping: null, reverse_shipping_payer: null,
    exchange_price_difference_mode: null, excluded_notes: "- Draft-only exclusion", ...extra,
  });
  const snapshotOf = async (published) => JSON.stringify(await pool.query("SELECT * FROM return_policies WHERE id = $1", [published.id]).then((r) => r.rows[0]));

  test.before(async () => {
    admin.id = (await one("INSERT INTO admins (name, email, password_hash) VALUES ('A',$1,'x') RETURNING id", [`pv-${sfx}@example.test`])).id;
    fx.userId = (await one("INSERT INTO users (name,email,mobile) VALUES ('Policy Buyer',$1,$2) RETURNING id", [`pv-${sfx}@example.test`, mobile])).id;
    const cat = await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`PV ${sfx}`, `pv-${sfx}`]);
    fx.productId = (await one("INSERT INTO products (name, slug, sku, category_id, price, stock, active) VALUES ($1,$2,$3,$4,500,10,TRUE) RETURNING id",
      [`P ${sfx}`, `pv-p-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), cat.id])).id;
    fx.varId = (await one("INSERT INTO product_variants (product_id, variant_name, price, stock) VALUES ($1,'A',500,9) RETURNING id", [fx.productId])).id;
    // The shared published policy is never changed by tests; make sure one exists.
    const published = await one("SELECT id FROM return_policies WHERE is_published = TRUE LIMIT 1");
    if (!published) await svc.savePolicy({ ...draftBody(), is_published: true, return_window_days: null, exchange_window_days: null, policy_text: "Test policy", excluded_notes: "" }, admin.id);
  });

  test.after(async () => {
    try {
      const orders = (await pool.query("SELECT id FROM orders WHERE user_id = $1", [fx.userId])).rows.map((r) => r.id);
      const reqs = (await pool.query("SELECT id FROM return_requests WHERE order_id = ANY($1)", [orders])).rows.map((r) => r.id);
      await pool.query("DELETE FROM email_notifications WHERE request_id = ANY($1) OR order_id = ANY($2)", [reqs, orders]);
      await pool.query("DELETE FROM return_requests WHERE id = ANY($1)", [reqs]);
      for (const table of ["order_items", "payments", "order_status_history"]) await pool.query(`DELETE FROM ${table} WHERE order_id = ANY($1)`, [orders]);
      await pool.query("DELETE FROM orders WHERE id = ANY($1)", [orders]);
      // only the unpublished draft rows this test created
      await pool.query("DELETE FROM return_policies WHERE is_published = FALSE AND created_by = $1", [admin.id]);
      await pool.query("DELETE FROM inventory WHERE variant_id = $1", [fx.varId]);
      await pool.query("DELETE FROM product_variants WHERE product_id = $1", [fx.productId]);
      await pool.query("DELETE FROM products WHERE id = $1", [fx.productId]);
      await pool.query("DELETE FROM categories WHERE slug = $1", [`pv-${sfx}`]);
      await pool.query("DELETE FROM users WHERE id = $1", [fx.userId]);
      await pool.query("UPDATE return_policies SET created_by = NULL WHERE created_by = $1", [admin.id]).catch(() => {});
      await pool.query("DELETE FROM admins WHERE id = $1", [admin.id]).catch(() => {});
    } finally {
      await pool.end();
    }
  });

  test("saving a draft never changes the published policy, and publishing is only by is_published=true", async () => {
    const before = await svc.getAdminPolicy();
    const published = before.published;
    assert.ok(published, "a published policy exists");
    const frozen = await snapshotOf(published);
    const draft = await svc.savePolicy(draftBody(), admin.id);
    assert.equal(draft.is_published, false);
    assert.equal(draft.published_at, null);
    assert.ok(draft.version > before.latest.version, "a draft is a new version, not an overwrite");
    const after = await svc.getAdminPolicy();
    assert.equal(after.published.id, published.id, "the live policy is still the same row");
    assert.equal(await snapshotOf(after.published), frozen, "published row is byte-for-byte unchanged");
    assert.equal(after.latest.id, draft.id);
    // customers keep seeing the published policy, never the draft
    const live = await pool.query("SELECT policy_text FROM return_policies WHERE is_published ORDER BY version DESC LIMIT 1");
    assert.ok(!live.rows[0].policy_text.includes(`Draft ${sfx}`));
  });

  test("a request keeps the policy snapshot it was submitted under when later drafts are saved", async () => {
    const o = await one(`INSERT INTO orders (user_id, subtotal, discount, total_amount, payment_status, shipping_status, shipping_address)
       VALUES ($1,1000,0,1000,'PAID','DELIVERED','{"recipient_name":"T"}') RETURNING id, order_number`, [fx.userId]);
    const item = await one(`INSERT INTO order_items (order_id, product_id, variant_id, product_name, variant_name, sku, unit_price, quantity, line_total)
       VALUES ($1,$2,$3,'Item','A','SKU',500,2,1000) RETURNING id`, [o.id, fx.productId, fx.varId]);
    await pool.query("INSERT INTO order_status_history (order_id, status, source, description, event_timestamp) VALUES ($1,'DELIVERED','ADMIN','Delivered', NOW() - INTERVAL '1 hour')", [o.id]);
    await pool.query(`INSERT INTO payments (order_id, razorpay_order_id, razorpay_payment_id, amount, status, method, gateway_amount_paise, gateway_currency)
       VALUES ($1,$2,$3,1000,'CAPTURED','card',100000,'INR')`, [o.id, `order_${sfx}`, `pay_${sfx}`]);
    const lookup = await svc.lookupOrder({ orderNumber: o.order_number, contact: mobile });
    const request = await svc.submitRequest(lookup.token, {
      type: "RETURN", category: "WRONG_DAMAGED", issue_type: "DAMAGED_ITEM",
      comments: "The item arrived damaged and unusable.", items: [{ order_item_id: item.id, quantity: 1 }],
    });
    const snapshotBefore = (await one("SELECT policy_snapshot FROM return_requests WHERE id = $1", [request.id])).policy_snapshot;
    assert.ok(snapshotBefore && snapshotBefore.version, "the request stored a policy snapshot");
    await svc.savePolicy(draftBody({ policy_text: `## Another draft ${sfx}` }), admin.id);
    await svc.savePolicy(draftBody({ return_window_days: 3 }), admin.id);
    const snapshotAfter = (await one("SELECT policy_snapshot FROM return_requests WHERE id = $1", [request.id])).policy_snapshot;
    assert.deepEqual(snapshotAfter, snapshotBefore, "historical snapshot is unchanged by new drafts");
    assert.ok(!JSON.stringify(snapshotAfter).includes("Another draft"));
  });

  test("the policy validator rejects invalid windows before anything is stored", async () => {
    const { policySchema } = require("../../src/validators/returnValidators");
    for (const bad of [0, -1, 366, 1.5]) {
      assert.equal(policySchema.safeParse(draftBody({ return_window_days: bad })).success, false, `return ${bad}`);
      assert.equal(policySchema.safeParse(draftBody({ exchange_window_days: bad })).success, false, `exchange ${bad}`);
    }
    assert.equal(policySchema.safeParse(draftBody({ return_window_days: 7, exchange_window_days: 7 })).success, true);
  });
}
