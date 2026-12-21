// Database-backed tests for DTDC tracking refresh and product variant deletion.
//
// Runs ONLY against a dedicated test/staging database with all migrations
// applied, and is skipped otherwise (same rule as carrierWorkflow.db.test.js):
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db
//
// No carrier request is ever made: fetch is replaced with a fake.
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
  test("tracking and variant database tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }

  const http = require("node:http");
  const jwt = require("jsonwebtoken");
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const app = require("../../src/app");
  const products = require("../../src/repositories/productRepository");
  const inventory = require("../../src/repositories/inventoryRepository");
  const tracking = require("../../src/repositories/orderTrackingRepository");
  const productService = require("../../src/services/productService");
  const dtdcService = require("../../src/services/dtdcShipmentService");

  const realFetch = globalThis.fetch;
  const run = randomBytes(4).toString("hex");
  const fx = {};
  let sequence = 0;
  let trackDetails = [];
  let server;

  const rows = async (sql, values = []) => (await pool.query(sql, values)).rows;
  const one = async (sql, values) => (await rows(sql, values))[0];
  const letters = () =>
    Array.from(randomBytes(5), (byte) => String.fromCharCode(65 + (byte % 26))).join("");

  const scan = (action, day) => ({
    strAction: action,
    strCode: action.slice(0, 3).toUpperCase(),
    strActionDate: `2026-12-${day}`,
    strActionTime: "10:00",
  });
  const picked = () => scan("Picked Up", "10");
  const delivered = () => scan("Delivered", "12");

  async function dtdcOrder({ paymentStatus = "PAID", shippingStatus = "CONFIRMED" } = {}) {
    sequence += 1;
    const awb = `D${run}${sequence}`;
    const order = await one(
      `INSERT INTO orders (user_id, subtotal, total_amount, shipping_address,
         payment_status, shipping_status, shipping_carrier, shipping_service)
       VALUES ($1, 10, 10, '{}', $2, $3, 'DTDC', 'DTDC_STANDARD') RETURNING id`,
      [fx.userId, paymentStatus, shippingStatus],
    );
    const shipment = await one(
      `INSERT INTO order_shipments (order_id, provider, carrier_service, service_name,
         external_order_reference, shipment_reference, awb, creation_status, request_fingerprint)
       VALUES ($1, 'DTDC', 'DTDC_STANDARD', 'DTDC Standard', $2, $2, $2, 'CREATED', 'fp')
       RETURNING id`,
      [order.id, awb],
    );
    return { id: order.id, shipmentId: shipment.id, awb };
  }

  const refresh = (order, details) => {
    trackDetails = details.map((detail) => ({ ...detail, strCNNo: order.awb }));
    return dtdcService.refreshTracking(order.id, {});
  };

  async function state(order) {
    const current = await one(
      `SELECT o.shipping_status, s.last_synced_at
       FROM orders o JOIN order_shipments s ON s.order_id = o.id WHERE o.id = $1`,
      [order.id],
    );
    const history = await rows(
      "SELECT status, source FROM order_status_history WHERE order_id = $1 ORDER BY event_timestamp",
      [order.id],
    );
    const events = await one(
      "SELECT COUNT(*)::int AS n FROM shipment_tracking_events WHERE order_id = $1",
      [order.id],
    );
    return {
      status: current.shipping_status,
      synced: current.last_synced_at !== null,
      history: history.map((row) => `${row.status}:${row.source}`),
      events: events.n,
    };
  }

  // A temporary trigger that fails one operation for one row only.
  async function failOn(t, table, operation, column, id) {
    const name = `test_fail_${run}_${(sequence += 1)}`;
    const record = operation === "DELETE" ? "OLD" : "NEW";
    await pool.query(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table} FOR EACH ROW
       WHEN (${record}.${column} = '${id}') EXECUTE FUNCTION ${name}()`,
    );
    let active = true;
    const remove = async () => {
      if (!active) return;
      active = false;
      await pool.query(`DROP TRIGGER ${name} ON ${table}`);
      await pool.query(`DROP FUNCTION ${name}()`);
    };
    t.after(remove);
    return remove;
  }

  // Writes what the pre-037 code left behind: events (and perhaps the order
  // status) saved, history missing.
  async function leaveIncomplete(order, detail, { status, orderStatus }) {
    await pool.query(
      `INSERT INTO shipment_tracking_events (order_id, shipment_id, awb, event_fingerprint,
         delhivery_status, provider_status_code, provider_action, normalized_status,
         event_timestamp, customer_message, raw_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '{}')`,
      [order.id, order.shipmentId, order.awb, randomBytes(32).toString("hex"),
        detail.strAction, detail.strCode, detail.strAction, status,
        `${detail.strActionDate}T10:00:00Z`, detail.strAction],
    );
    if (orderStatus) {
      await pool.query("UPDATE orders SET shipping_status = $2 WHERE id = $1", [order.id, orderStatus]);
    }
  }

  async function makeProduct(variantCount = 1) {
    const sku = letters();
    const product = await products.createProductWithChildren(
      {
        name: `Item ${sku}`, slug: `item-${sku}-${run}`.toLowerCase(), sku,
        category_id: fx.categoryId, price: 10, discount: 0, featured: false,
        popular: false, bestseller: false, is_new: false, sale: false,
        active: true, stock: 5, badges: [],
      },
      [],
      Array.from({ length: variantCount }, (_, index) => ({
        variant_name: `V${index}`, size: "M", sku: letters(), stock: 5, active: true,
      })),
    );
    const variants = await rows(
      "SELECT id, sku, variant_name, size, original_price FROM product_variants WHERE product_id = $1 ORDER BY display_order",
      [product.id],
    );
    return { id: product.id, variants };
  }

  const exists = async (table, column, id) =>
    (await rows(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [id])).length === 1;

  async function deleteOverHttp(productId, variantId) {
    const response = await realFetch(
      `http://127.0.0.1:${server.address().port}/api/admin/products/${productId}/variants/${variantId}`,
      { method: "DELETE", headers: { authorization: `Bearer ${fx.token}` } },
    );
    return { status: response.status, body: await response.json() };
  }

  test.before(async () => {
    Object.assign(env, {
      dtdcEnvironment: "staging",
      dtdcTrackingApiBaseUrl: "https://dtdc.invalid",
      dtdcTrackingToken: "fake-token",
    });
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ statusFlag: true, status: "SUCCESS", trackHeader: {}, trackDetails }), {
        headers: { "content-type": "application/json" },
      });
    fx.userId = (await one(
      "INSERT INTO users (name, email, mobile) VALUES ('T', $1, $2) RETURNING id",
      [`t-${run}@example.test`, `8${String(parseInt(run, 16)).padStart(10, "0").slice(-9)}`],
    )).id;
    const admin = await one(
      "INSERT INTO admins (name, email, password_hash) VALUES ('A', $1, 'x') RETURNING id, role",
      [`a-${run}@example.test`],
    );
    fx.token = jwt.sign({ sub: admin.id, type: "admin", role: admin.role }, env.jwtSecret, { expiresIn: "5m" });
    fx.categoryId = (await one(
      "INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id",
      [`Var ${run}`, `var-${run}`],
    )).id;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  test.after(async () => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
    await pool.end();
  });

  // ---- DTDC ----

  test("DTDC: a tracking event persists order status and history together", async () => {
    const order = await dtdcOrder();
    const result = await refresh(order, [picked()]);
    assert.equal(result.eventsImported, 1);
    assert.deepEqual(await state(order), {
      status: "SHIPPED", synced: true, history: ["SHIPPED:DTDC"], events: 1,
    });
  });

  test("DTDC: a history failure rolls back everything and a retry then succeeds", async (t) => {
    const order = await dtdcOrder();
    const restore = await failOn(t, "order_status_history", "INSERT", "order_id", order.id);
    await assert.rejects(refresh(order, [picked(), delivered()]), /injected failure/);
    assert.deepEqual(await state(order), { status: "CONFIRMED", synced: false, history: [], events: 0 });
    await restore();
    assert.equal((await refresh(order, [picked(), delivered()])).eventsImported, 2);
    assert.deepEqual(await state(order), {
      status: "DELIVERED", synced: true, history: ["SHIPPED:DTDC", "DELIVERED:DTDC"], events: 2,
    });
  });

  test("DTDC: duplicate and concurrent refreshes add no duplicate history", async () => {
    const order = await dtdcOrder();
    const results = await Promise.all([refresh(order, [picked()]), refresh(order, [picked()])]);
    assert.deepEqual(results.map((r) => r.eventsImported).sort(), [0, 1]);
    assert.equal((await refresh(order, [picked()])).eventsImported, 0);
    assert.deepEqual((await state(order)).history, ["SHIPPED:DTDC"]);
  });

  test("DTDC: incomplete events left by the old code are recovered once", async () => {
    const order = await dtdcOrder();
    await leaveIncomplete(order, picked(), { status: "SHIPPED", orderStatus: "SHIPPED" });
    await leaveIncomplete(order, delivered(), { status: "DELIVERED", orderStatus: "DELIVERED" });
    // DTDC no longer returns the events: recovery works from the stored rows.
    await refresh(order, []);
    await refresh(order, []);
    assert.deepEqual(await state(order), {
      status: "DELIVERED", synced: true, history: ["SHIPPED:DTDC", "DELIVERED:DTDC"], events: 2,
    });
  });

  test("DTDC: an event saved without its status update is applied on retry", async () => {
    const order = await dtdcOrder();
    await leaveIncomplete(order, picked(), { status: "SHIPPED" });
    await refresh(order, []);
    const after = await state(order);
    assert.equal(after.status, "SHIPPED");
    assert.deepEqual(after.history, ["SHIPPED:DTDC"]);
  });

  test("DTDC: unpaid, cancelled and returned orders are not progressed or backfilled", async () => {
    for (const options of [
      { paymentStatus: "PENDING" },
      { shippingStatus: "CANCELLED" },
      { shippingStatus: "RETURNED" },
    ]) {
      const order = await dtdcOrder(options);
      await refresh(order, [delivered()]);
      await refresh(order, [delivered()]);
      const after = await state(order);
      assert.equal(after.status, options.shippingStatus || "CONFIRMED");
      assert.deepEqual(after.history, []);
      assert.equal(after.events, 1);
    }
  });

  // ---- Delhivery regression ----

  test("Delhivery tracking still records status and history once, atomically", async (t) => {
    sequence += 1;
    const awb = `H${run}${sequence}`;
    const order = await one(
      `INSERT INTO orders (user_id, subtotal, total_amount, shipping_address, payment_status, shipping_status)
       VALUES ($1, 10, 10, '{}', 'PAID', 'CONFIRMED') RETURNING id`,
      [fx.userId],
    );
    await pool.query(
      `INSERT INTO order_shipments (order_id, external_order_reference, awb, creation_status, request_fingerprint)
       VALUES ($1, $2, $2, 'CREATED', 'fp')`,
      [order.id, awb],
    );
    const event = {
      awb, fingerprint: randomBytes(32).toString("hex"), status: "In Transit",
      normalizedStatus: "SHIPPED", eventTimestamp: new Date(), isException: false, rawPayload: {},
    };
    const restore = await failOn(t, "order_status_history", "INSERT", "order_id", order.id);
    await assert.rejects(tracking.applyTrackingEvent(event), /injected failure/);
    assert.equal((await state(order)).events, 0);
    await restore();
    assert.equal((await tracking.applyTrackingEvent(event)).duplicate, false);
    assert.equal((await tracking.applyTrackingEvent(event)).duplicate, true);
    const after = await state(order);
    assert.equal(after.status, "SHIPPED");
    assert.deepEqual(after.history, ["SHIPPED:DELHIVERY"]);
  });

  // ---- Variant deletion ----

  test("variants: a newly added variant and its inventory row are deleted over HTTP", async () => {
    const product = await makeProduct(0);
    const variant = await products.createVariant(product.id, {
      variant_name: "New", sku: letters(), stock: 1, active: true,
    });
    assert.equal(await exists("inventory", "variant_id", variant.id), true);
    assert.equal((await deleteOverHttp(product.id, variant.id)).status, 200);
    assert.equal(await exists("inventory", "variant_id", variant.id), false);
    assert.equal(await exists("product_variants", "id", variant.id), false);
  });

  test("variants: deletion keeps inventory history and its snapshots", async () => {
    const product = await makeProduct(2);
    const [variant, sibling] = product.variants;
    await inventory.adjustStock({ productId: product.id, variantId: variant.id, type: "add", quantity: 3 });
    const read = () => one(
      `SELECT id, variant_id, product_id, variant_id_snapshot, variant_name_snapshot,
              variant_sku_snapshot, variant_size_snapshot, quantity, stock_after
       FROM inventory_transactions WHERE variant_id_snapshot = $1`,
      [variant.id],
    );
    const before = await read();
    await productService.deleteVariant(product.id, variant.id);
    assert.deepEqual(await read(), { ...before, variant_id: null });
    assert.equal(before.variant_sku_snapshot, variant.sku);
    assert.equal(await exists("inventory", "variant_id", sibling.id), true);
  });

  test("variants: a failed variant delete restores the inventory row", async (t) => {
    const product = await makeProduct();
    const [variant] = product.variants;
    await failOn(t, "product_variants", "DELETE", "id", variant.id);
    await assert.rejects(products.deleteVariant(product.id, variant.id), /injected failure/);
    assert.equal(await exists("inventory", "variant_id", variant.id), true);
    assert.equal(await exists("product_variants", "id", variant.id), true);
  });

  test("variants: deleting one used by an order returns 409 and changes nothing", async () => {
    const product = await makeProduct();
    const [variant] = product.variants;
    const order = await dtdcOrder();
    await pool.query(
      `INSERT INTO order_items (order_id, product_id, variant_id, product_name, unit_price, quantity, line_total)
       VALUES ($1, $2, $3, 'x', 10, 1, 10)`,
      [order.id, product.id, variant.id],
    );
    const response = await deleteOverHttp(product.id, variant.id);
    assert.equal(response.status, 409);
    assert.equal(response.body.success, false);
    assert.equal(await exists("inventory", "variant_id", variant.id), true);
    assert.equal(await exists("product_variants", "id", variant.id), true);
  });

  test("variants: another product's variant id deletes nothing", async () => {
    const first = await makeProduct();
    const second = await makeProduct();
    const [variant] = second.variants;
    assert.equal(await products.deleteVariant(first.id, variant.id), null);
    assert.equal(await exists("inventory", "variant_id", variant.id), true);
  });

  // ---- Regressions ----

  test("product deletion still removes the product, variants and inventory", async () => {
    const product = await makeProduct(2);
    await productService.deleteProduct(product.id);
    assert.equal(await exists("products", "id", product.id), false);
    for (const variant of product.variants) {
      assert.equal(await exists("inventory", "variant_id", variant.id), false);
    }
  });

  test("removing a variant in the product form still only deactivates it", async () => {
    const product = await makeProduct(2);
    const [kept, removed] = product.variants;
    await products.updateProduct(product.id, {}, [{ ...kept, price: null, stock: 5, active: true }]);
    const row = await one("SELECT active FROM product_variants WHERE id = $1", [removed.id]);
    assert.equal(row.active, false);
    assert.equal(await exists("inventory", "variant_id", removed.id), true);
  });
}
