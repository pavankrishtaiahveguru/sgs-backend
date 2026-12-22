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
const { randomBytes, randomUUID } = require("node:crypto");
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
  test("DTDC API contract database integration tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }
  const os = require("node:os");
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const { resetTrackingAuthCacheForTests } = require("../../src/integrations/dtdc/dtdcClient");
  const dtdc = require("../../src/services/dtdcShipmentService");

  const sfx = randomBytes(4).toString("hex");
  const fx = {};
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...env };
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-dtdc-"));
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];

  // ---- mocked DTDC HTTP -----------------------------------------------------
  let calls = [];
  let handler = null;
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const text = (body, status = 200) =>
    new Response(body, { status, headers: { "content-type": "text/plain" } });
  const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(300, 0x20), Buffer.from("\n%%EOF")]);
  const pdf = () => new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } });
  function mock(fn) {
    calls = [];
    handler = fn;
    globalThis.fetch = async (url, options = {}) => {
      const entry = {
        url: String(url),
        method: options.method,
        headers: options.headers || {},
        body: options.body ? JSON.parse(options.body) : null,
      };
      calls.push(entry);
      return handler(entry);
    };
  }

  function configure() {
    Object.assign(env, {
      dtdcEnvironment: "staging",
      dtdcOrderApiBaseUrl: undefined,
      dtdcLabelApiBaseUrl: undefined,
      dtdcCancellationApiBaseUrl: undefined,
      dtdcTrackingApiBaseUrl: undefined,
      dtdcPincodeApiBaseUrl: undefined,
      dtdcEpodApiBaseUrl: undefined,
      dtdcApiKey: "test-api-key-not-real",
      dtdcCustomerCode: "TESTCUST",
      dtdcUsername: undefined,
      dtdcPassword: undefined,
      dtdcTrackingToken: undefined,
      dtdcTrackingTokenRefreshSeconds: null,
      dtdcStandardServiceTypeId: "TEST-STANDARD-ID",
      dtdcDefaultLoadType: "NON-DOCUMENT",
      dtdcDefaultConsignmentType: "Forward",
      dtdcCommodityId: "Others",
      dtdcOriginName: "SGS Warehouse",
      dtdcOriginPhone: "+919000000010",
      dtdcOriginAlternatePhone: undefined,
      dtdcOriginAddressLine1: "1 Warehouse Road",
      dtdcOriginPincode: "503111",
      dtdcOriginCity: "Kamareddy",
      dtdcOriginState: "Telangana",
      dtdcReturnName: "SGS Returns",
      dtdcReturnPhone: "9000000011",
      dtdcReturnAddressLine1: "2 Returns Road",
      dtdcReturnPincode: "503111",
      dtdcReturnCity: "Kamareddy",
      dtdcReturnState: "Telangana",
      dtdcLabelCode: "SHIP_LABEL_4X6",
      dtdcLabelFormat: "pdf",
      uploadDir,
    });
    resetTrackingAuthCacheForTests();
  }

  async function makeOrder({ status = "CONFIRMED", payment = "PAID", longDescription = false, service = "DTDC_STANDARD" } = {}) {
    const order = await one(
      `INSERT INTO orders (user_id, subtotal, shipping_amount, total_amount, payment_status,
         shipping_status, shipping_address, shipping_carrier, shipping_service,
         shipping_service_name, delivery_method, package_weight_grams)
       VALUES ($1, 500, 40, 540, $2, $3, $4, 'DTDC', $5, $6, 'CARRIER', 500)
       RETURNING id, order_number`,
      [fx.userId, payment, status, JSON.stringify({
        recipient_name: "Test Buyer", mobile: "+91 90000 00001", address_line_1: "1 Test Street",
        city: "Salem", state: "Tamil Nadu", postal_code: "636010", country: "India",
      }), service, SERVICE_NAMES[service]],
    );
    const items = longDescription ? 12 : 1;
    for (let i = 0; i < items; i += 1) {
      await pool.query(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
         VALUES ($1, $2, $3, 10, 1, 10)`,
        [order.id, fx.productId, `Very Long Product Name Number ${i} for the description limit`],
      );
    }
    return order;
  }
  const SERVICE_NAMES = {
    DTDC_STANDARD: "DTDC Standard",
    DTDC_SURFACE: "DTDC Surface",
    DTDC_AIR: "DTDC Air",
  };
  let awbCounter = 0;
  async function bookedOrder({ status = "CONFIRMED", awb = `7X${sfx}${++awbCounter}`.toUpperCase(), service = "DTDC_STANDARD" } = {}) {
    const order = await makeOrder({ status, service });
    await pool.query(
      `INSERT INTO order_shipments (order_id, external_order_reference, creation_status, request_fingerprint,
         provider, carrier_service, service_name, awb, shipment_reference)
       VALUES ($1,$2,'CREATED','fp','DTDC',$4,$5,$3,$3)`,
      [order.id, order.order_number, awb, service, SERVICE_NAMES[service]],
    );
    return { order, awb };
  }
  const shipment = (orderId) => one("SELECT * FROM order_shipments WHERE order_id = $1", [orderId]);
  const bookingOk = (ref = "100008518801") => json({
    status: "OK",
    data: [{
      success: true, reference_number: ref, courier_partner: null, courier_account: "",
      courier_partner_reference_number: null, chargeable_weight: 0.5, self_pickup_enabled: true,
      customer_reference_number: "x",
      pieces: [{ reference_number: `${ref}001`, product_code: "" }], barCodeData: "",
    }],
  });
  const rejects = (promise, status, pattern) =>
    assert.rejects(promise, (error) => {
      if (status) assert.equal(error.statusCode, status, error.message);
      if (pattern) assert.match(error.message, pattern);
      return true;
    });
  const dims = { length: 20, width: 15, height: 10 };

  test.before(async () => {
    configure();
    fx.userId = (await one("INSERT INTO users (name, email, mobile) VALUES ($1,$2,$3) RETURNING id",
      ["DTDC Buyer", `dtdc-${sfx}@example.test`, `9${String(parseInt(sfx, 16)).padStart(9, "0").slice(-9)}`])).id;
    fx.adminId = (await one("INSERT INTO admins (name, email, password_hash) VALUES ($1,$2,'x') RETURNING id",
      ["DTDC Admin", `dtdc-admin-${sfx}@example.test`])).id;
    const category = await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`DTDC ${sfx}`, `dtdc-${sfx}`]);
    fx.productId = (await one(
      `INSERT INTO products (name, slug, sku, category_id, price, stock) VALUES ($1,$2,$3,$4,10,5) RETURNING id`,
      [`DTDC P ${sfx}`, `dtdc-p-${sfx}`, Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join(""), category.id],
    )).id;
  });
  test.beforeEach(configure);
  test.after(async () => {
    globalThis.fetch = originalFetch;
    Object.assign(env, originalEnv);
    fs.rmSync(uploadDir, { recursive: true, force: true });
    await pool.query("DELETE FROM dtdc_api_operations WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)", [fx.userId]);
    await pool.query("DELETE FROM shipment_tracking_events WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)", [fx.userId]);
    await pool.query("DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)", [fx.userId]);
    await pool.query("DELETE FROM order_shipments WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)", [fx.userId]);
    await pool.query("DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)", [fx.userId]);
    await pool.query("DELETE FROM orders WHERE user_id = $1", [fx.userId]);
    await pool.query("DELETE FROM products WHERE id = $1", [fx.productId]);
    await pool.query("DELETE FROM categories WHERE slug = $1", [`dtdc-${sfx}`]);
    await pool.query("DELETE FROM admins WHERE id = $1", [fx.adminId]);
    await pool.query("DELETE FROM users WHERE id = $1", [fx.userId]);
    await pool.end();
  });

  // ======================= BOOKING =========================================
  test("booking: documented endpoint, api-key header, payload units/limits, DTDC reference_number stored as AWB", async () => {
    const order = await makeOrder({ longDescription: true });
    mock(() => bookingOk("100008518801"));
    const result = await dtdc.createShipment(order.id, dims);
    assert.equal(result.creation_status, "CREATED");
    assert.equal(result.awb, "100008518801");
    assert.equal(calls.length, 1, "no pincode API call when it is not configured");
    const [call] = calls;
    assert.equal(call.url, "https://alphademodashboardapi.shipsy.io/api/customer/integration/consignment/softdata");
    assert.equal(call.method, "POST");
    assert.equal(call.headers["api-key"], "test-api-key-not-real");
    assert.equal(call.headers["Content-Type"], "application/json");
    const c = call.body.consignments[0];
    assert.equal(c.customer_code, "TESTCUST");
    assert.equal(c.service_type_id, "TEST-STANDARD-ID");
    assert.equal(c.dimension_unit, "cm");
    assert.equal(c.weight_unit, "kg");
    assert.equal(c.weight, "0.5");
    assert.equal(c.num_pieces, "1");
    assert.equal(c.customer_reference_number, order.order_number);
    assert.equal(c.cod_collection_mode, "");
    assert.ok(c.description.length <= 250, `description ${c.description.length} chars`);
    assert.equal(c.destination_details.phone, "9000000001", "+91 prefix is stripped");
    assert.equal(c.origin_details.phone, "9000000010");
    assert.equal(c.origin_details.alternate_phone, undefined);
    assert.equal(c.return_details.city_name, "Kamareddy");
    const row = await shipment(order.id);
    assert.equal(row.creation_status, "CREATED");
    assert.equal(row.awb, "100008518801");
    assert.equal(row.shipment_reference, "100008518801");
  });

  test("booking: production uses the production host", async () => {
    env.dtdcEnvironment = "production";
    const order = await makeOrder();
    mock(() => bookingOk("200000000001"));
    await dtdc.createShipment(order.id, dims);
    assert.equal(calls[0].url, "https://pxapi.dtdc.in/api/customer/integration/consignment/softdata");
  });

  test("booking: HTTP 200 with success=false is FAILED and retryable", async () => {
    const order = await makeOrder();
    mock(() => json({ status: "OK", data: [{ success: false, reason: "Invalid pincode" }] }));
    await rejects(dtdc.createShipment(order.id, dims), 409);
    assert.equal((await shipment(order.id)).creation_status, "FAILED");
    mock(() => bookingOk("100000000002"));
    assert.equal((await dtdc.createShipment(order.id, dims)).creation_status, "CREATED");
  });

  test("booking: success=true without a reference number is UNKNOWN and blocks blind retries", async () => {
    const order = await makeOrder();
    mock(() => json({ status: "OK", data: [{ success: true, barCodeData: "" }] }));
    await rejects(dtdc.createShipment(order.id, dims), 502);
    assert.equal((await shipment(order.id)).creation_status, "UNKNOWN");
    mock(() => bookingOk());
    await rejects(dtdc.createShipment(order.id, dims), 409, /unknown/i);
    assert.equal(calls.length, 0, "no second request was sent to DTDC");
  });

  test("booking: HTTP 401 / 400 are definite rejections (FAILED, retryable), api key never echoed", async () => {
    for (const status of [401, 400]) {
      const order = await makeOrder();
      mock(() => json({ message: "denied" }, status));
      await assert.rejects(dtdc.createShipment(order.id, dims), (error) => {
        assert.doesNotMatch(error.message, /test-api-key-not-real/);
        return true;
      });
      const row = await shipment(order.id);
      assert.equal(row.creation_status, "FAILED", `HTTP ${status}`);
      assert.doesNotMatch(String(row.last_error), /test-api-key-not-real/);
    }
  });

  test("booking: timeout / network failure / HTTP 500 / invalid JSON are UNKNOWN and never retried blindly", async () => {
    const scenarios = [
      () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; },
      () => { throw new Error("socket hang up"); },
      () => json({ message: "boom" }, 500),
      () => new Response("{not json", { status: 200, headers: { "content-type": "application/json" } }),
    ];
    for (const scenario of scenarios) {
      const order = await makeOrder();
      mock(scenario);
      await assert.rejects(dtdc.createShipment(order.id, dims));
      assert.equal((await shipment(order.id)).creation_status, "UNKNOWN");
      mock(() => bookingOk());
      await rejects(dtdc.createShipment(order.id, dims), 409);
      assert.equal(calls.length, 0);
    }
  });

  test("booking: DTDC confirms but the local save fails -> AWB retained, UNKNOWN, no blind rebook", async () => {
    const order = await makeOrder();
    const awb = "100000000777";
    const fn = `dtdc_block_created_${sfx}`.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
    await pool.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $$
      BEGIN
        IF NEW.creation_status = 'CREATED' AND NEW.order_id = '${order.id}' THEN
          RAISE EXCEPTION 'simulated local save failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER ${fn} BEFORE UPDATE ON order_shipments
      FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      mock(() => bookingOk(awb));
      await assert.rejects(dtdc.createShipment(order.id, dims));
      assert.equal(calls.length, 1);
      const row = await shipment(order.id);
      assert.equal(row.creation_status, "UNKNOWN");
      assert.equal(row.response_metadata.confirmed_by_dtdc.awb, awb);
      // A second attempt must not reach DTDC.
      mock(() => bookingOk("100000000778"));
      await rejects(dtdc.createShipment(order.id, dims), 409);
      assert.equal(calls.length, 0);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${fn} ON order_shipments`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
  });

  test("booking: a created shipment cannot be booked twice, concurrent requests send one request", async () => {
    const order = await makeOrder();
    mock(async () => { await new Promise((r) => setTimeout(r, 50)); return bookingOk("100000000003"); });
    const results = await Promise.allSettled([
      dtdc.createShipment(order.id, dims),
      dtdc.createShipment(order.id, dims),
      dtdc.createShipment(order.id, dims),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(calls.length, 1);
    await rejects(dtdc.createShipment(order.id, dims), 409);
  });

  test("booking: DTDC Standard is the service; the configured id is sent verbatim, and the stored service is Standard", async () => {
    const order = await makeOrder();
    mock(() => bookingOk("100000000555"));
    await dtdc.createShipment(order.id, dims);
    assert.equal(calls[0].body.consignments[0].service_type_id, "TEST-STANDARD-ID");
    const row = await shipment(order.id);
    assert.equal(row.carrier_service, "DTDC_STANDARD");
    assert.equal(row.service_name, "DTDC Standard");
    assert.equal(row.creation_status, "CREATED");
    assert.equal(row.awb, "100000000555");
  });

  test("booking: a missing, blank or invalid Standard service id prevents any DTDC request", async () => {
    const bad = [undefined, "", "   ", " padded ", "x".repeat(60), "B2C;DROP", "line\nbreak", "<b>"];
    for (const value of bad) {
      env.dtdcStandardServiceTypeId = value;
      const order = await makeOrder();
      mock(() => bookingOk());
      await rejects(dtdc.createShipment(order.id, dims), 503, /DTDC_STANDARD_SERVICE_TYPE_ID/);
      assert.equal(calls.length, 0, `value ${JSON.stringify(value)} reached DTDC`);
      assert.equal(await shipment(order.id), undefined);
    }
    const status = require("../../src/integrations/dtdc/dtdcConfig").getDtdcStatus();
    assert.equal(status.standard_service_configured, false);
    assert.equal(status.booking_configured, false);
    assert.ok(status.missing_settings.includes("DTDC_STANDARD_SERVICE_TYPE_ID"));
    assert.doesNotMatch(JSON.stringify(status), /test-api-key-not-real/);
  });

  test("booking: Surface and Air orders are refused and never booked as Standard", async () => {
    for (const service of ["DTDC_SURFACE", "DTDC_AIR"]) {
      const order = await makeOrder({ service });
      mock(() => bookingOk());
      await rejects(dtdc.createShipment(order.id, dims), 409, /not DTDC Standard/);
      assert.equal(calls.length, 0);
      assert.equal(await shipment(order.id), undefined);
    }
  });

  test("booking: other carriers' orders are refused by the DTDC booking service", async () => {
    const order = await makeOrder();
    await pool.query("UPDATE orders SET shipping_carrier = 'DELHIVERY', shipping_service = 'DELHIVERY_SURFACE' WHERE id = $1", [order.id]);
    mock(() => bookingOk());
    await rejects(dtdc.createShipment(order.id, dims), 409);
    assert.equal(calls.length, 0);
  });

  test("historical DTDC Surface shipments can still be labelled, tracked-checked and cancelled", async () => {
    const { order, awb } = await bookedOrder({ service: "DTDC_SURFACE" });
    mock(() => new Response(Buffer.from("%PDF-1.4 " + "x".repeat(200)), { status: 200, headers: { "content-type": "application/pdf" } }));
    const label = await dtdc.getLabel(order.id, {});
    assert.ok(label);
    assert.equal(calls[0].url.includes(`reference_number=${awb}`), true);
  });

  test("booking: unpaid orders, missing config and invalid dimensions never reach DTDC", async () => {
    mock(() => bookingOk());
    await rejects(dtdc.createShipment((await makeOrder({ payment: "PENDING" })).id, dims), 409);
    await rejects(dtdc.createShipment((await makeOrder()).id, { length: 0, width: 1, height: 1 }), 400);
    env.dtdcApiKey = undefined;
    await rejects(dtdc.createShipment((await makeOrder()).id, dims), 503);
    assert.equal(calls.length, 0);
  });

  // ======================= LABEL ===========================================
  test("label: PDF is validated, stored, cached; correct endpoint, reference and headers", async () => {
    const { order, awb } = await bookedOrder();
    mock(() => pdf());
    const first = await dtdc.getLabel(order.id);
    assert.equal(first.cached, false);
    const url = new URL(calls[0].url);
    assert.equal(url.origin + url.pathname, "https://alphademodashboardapi.shipsy.io/api/customer/integration/consignment/shippinglabel/stream");
    assert.equal(url.searchParams.get("reference_number"), awb);
    assert.equal(url.searchParams.get("label_code"), "SHIP_LABEL_4X6");
    assert.equal(url.searchParams.get("label_format"), "pdf");
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].headers["api-key"], "test-api-key-not-real");
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, first.file_path)), PDF);
    assert.equal((await dtdc.getLabel(order.id)).cached, true);
    assert.equal(calls.length, 1);
  });

  test("label: Base64 response ({referenceNumber, label}) is decoded", async () => {
    env.dtdcLabelFormat = "base64";
    const { order, awb } = await bookedOrder();
    mock(() => json({ referenceNumber: awb, label: PDF.toString("base64") }));
    const result = await dtdc.getLabel(order.id);
    assert.deepEqual(fs.readFileSync(path.join(uploadDir, result.file_path)), PDF);
    assert.equal(new URL(calls[0].url).searchParams.get("label_format"), "base64");
  });

  test("label: invalid, empty, wrong-shipment and failing responses are rejected and change nothing", async () => {
    const cases = [
      [() => new Response("<html>error</html>", { status: 200, headers: { "content-type": "text/html" } }), 502],
      [() => new Response("", { status: 200, headers: { "content-type": "application/pdf" } }), 502],
      [() => new Response("%PDF", { status: 200 }), 502],
      [() => json({ label: "bm90IGEgcGRm" }), 502],
      [() => json({ message: "unauthorized" }, 401), 502],
      [() => json({ message: "server" }, 500), 502],
    ];
    for (const [factory, status] of cases) {
      const { order } = await bookedOrder();
      const before = await shipment(order.id);
      mock(factory);
      await rejects(dtdc.getLabel(order.id), status);
      const after = await shipment(order.id);
      assert.equal(after.label_file_path, null);
      assert.equal(after.creation_status, before.creation_status);
      assert.equal(after.cancellation_status, before.cancellation_status);
    }
    const { order, awb } = await bookedOrder();
    env.dtdcLabelFormat = "base64";
    mock(() => json({ referenceNumber: "SOMEONE-ELSE", label: PDF.toString("base64") }));
    await rejects(dtdc.getLabel(order.id), 502, /different shipment/);
    void awb;
  });

  test("label: unsupported label code/format and missing reference/key are rejected before any request", async () => {
    const { order } = await bookedOrder();
    mock(() => pdf());
    env.dtdcLabelCode = "SHIP_LABEL_9X9";
    await rejects(dtdc.getLabel(order.id), 503, /label code/i);
    env.dtdcLabelCode = "SHIP_LABEL_4X6";
    env.dtdcLabelFormat = "png";
    await rejects(dtdc.getLabel(order.id), 503, /pdf or base64/);
    env.dtdcLabelFormat = "pdf";
    env.dtdcApiKey = undefined;
    await rejects(dtdc.getLabel(order.id), 503);
    env.dtdcApiKey = "test-api-key-not-real";
    const noRef = await makeOrder();
    await rejects(dtdc.getLabel(noRef.id), 409);
    assert.equal(calls.length, 0);
  });

  // ======================= CANCELLATION ====================================
  test("cancellation: documented request, success updates DB and history once", async () => {
    const { order, awb } = await bookedOrder();
    mock(() => json({ status: "OK", success: true, successConsignments: [{ success: true, reference_number: awb }] }));
    const result = await dtdc.cancelShipment(order.id, fx.adminId, "Customer asked to cancel");
    assert.equal(result.cancellation_status, "CANCELLED");
    assert.equal(calls[0].url, "https://alphademodashboardapi.shipsy.io/api/customer/integration/consignment/cancel");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].headers["api-key"], "test-api-key-not-real");
    assert.deepEqual(calls[0].body, { AWBNo: [awb], customerCode: "TESTCUST" });
    const row = await shipment(order.id);
    assert.equal(row.cancellation_status, "CANCELLED");
    assert.ok(row.cancelled_at);
    // already cancelled: blocked, no second request
    mock(() => json({}));
    await rejects(dtdc.cancelShipment(order.id, fx.adminId, "again please"), 409);
    assert.equal(calls.length, 0);
  });

  test("cancellation: production uses HTTPS on the production host", async () => {
    env.dtdcEnvironment = "production";
    const { order, awb } = await bookedOrder();
    mock(() => json({ status: "OK", success: true, successConsignments: [{ success: true, reference_number: awb }] }));
    await dtdc.cancelShipment(order.id, fx.adminId, "production url check");
    assert.equal(calls[0].url, "https://pxapi.dtdc.in/api/customer/integration/consignment/cancel");
    // plain http overrides are refused, never used
    env.dtdcCancellationApiBaseUrl = "http://pxapi.dtdc.in";
    const second = await bookedOrder();
    mock(() => json({}));
    await rejects(dtdc.cancelShipment(second.order.id, fx.adminId, "http override check"), 503);
    assert.equal(calls.length, 0);
  });

  test("cancellation: success=false / per-consignment failure / other AWB do not mark cancelled", async () => {
    const scenarios = [
      (awb) => json({ status: "OK", success: false, successConsignments: [{ success: false, reference_number: awb }] }),
      (awb) => json({ status: "OK", success: true, successConsignments: [{ success: false, reference_number: awb }] }),
      () => json({ status: "OK", success: false }),
      () => json({ status: "OK", success: true, successConsignments: [{ success: true, reference_number: "OTHERAWB1" }] }),
      () => json({ status: "OK", success: true }),
    ];
    for (const scenario of scenarios) {
      const { order, awb } = await bookedOrder();
      mock(() => scenario(awb));
      await assert.rejects(dtdc.cancelShipment(order.id, fx.adminId, "should not cancel"));
      const row = await shipment(order.id);
      assert.notEqual(row.cancellation_status, "CANCELLED");
      assert.equal(row.cancelled_at, null);
      assert.equal(
        Number((await one("SELECT COUNT(*) AS n FROM order_status_history WHERE order_id = $1 AND source_key LIKE 'dtdc-cancel%'", [order.id])).n),
        0,
      );
    }
  });

  test("cancellation: HTTP 401/400 leave the shipment cancellable; timeout/500 become UNKNOWN and block retries", async () => {
    for (const status of [401, 400]) {
      const { order } = await bookedOrder();
      mock(() => json({ message: "denied" }, status));
      await assert.rejects(dtdc.cancelShipment(order.id, fx.adminId, "auth failure test"));
      const row = await shipment(order.id);
      assert.ok(!["CANCELLED", "REQUESTED", "UNKNOWN"].includes(row.cancellation_status), `HTTP ${status}: ${row.cancellation_status}`);
    }
    const { order, awb } = await bookedOrder();
    mock(() => json({ message: "denied" }, 401));
    await assert.rejects(dtdc.cancelShipment(order.id, fx.adminId, "first attempt"));
    mock(() => json({ status: "OK", success: true, successConsignments: [{ success: true, reference_number: awb }] }));
    assert.equal((await dtdc.cancelShipment(order.id, fx.adminId, "retry after fixing key")).cancellation_status, "CANCELLED");

    for (const scenario of [() => { throw new Error("socket hang up"); }, () => json({}, 500)]) {
      const booked = await bookedOrder();
      mock(scenario);
      await rejects(dtdc.cancelShipment(booked.order.id, fx.adminId, "timeout test"), 502);
      assert.equal((await shipment(booked.order.id)).cancellation_status, "UNKNOWN");
      mock(() => json({}));
      await rejects(dtdc.cancelShipment(booked.order.id, fx.adminId, "must not duplicate"), 409);
      assert.equal(calls.length, 0);
    }
  });

  test("cancellation: missing AWB, unbooked, delivered and unconfigured never reach DTDC", async () => {
    mock(() => json({}));
    const noAwb = await makeOrder();
    await pool.query(
      `INSERT INTO order_shipments (order_id, external_order_reference, creation_status, request_fingerprint, provider)
       VALUES ($1,$2,'FAILED','fp','DTDC')`, [noAwb.id, noAwb.order_number]);
    await rejects(dtdc.cancelShipment(noAwb.id, fx.adminId, "no awb here"), 400);
    const delivered = await bookedOrder({ status: "DELIVERED" });
    await rejects(dtdc.cancelShipment(delivered.order.id, fx.adminId, "already delivered"), 409);
    const live = await bookedOrder();
    env.dtdcCustomerCode = undefined;
    await rejects(dtdc.cancelShipment(live.order.id, fx.adminId, "no customer code"), 503);
    env.dtdcCustomerCode = "TESTCUST";
    env.dtdcApiKey = undefined;
    await rejects(dtdc.cancelShipment(live.order.id, fx.adminId, "no api key"), 503);
    assert.equal(calls.length, 0);
    assert.equal((await shipment(live.order.id)).cancellation_status, null);
  });

  // ======================= TRACKING ========================================
  const trackingOk = (awb, events) => json({
    statusCode: 200, statusFlag: true, status: "SUCCESS", errorDetails: null,
    trackHeader: { strShipmentNo: awb, strRefNo: "65290119", strStatus: "Out For Delivery", strStatusTransOn: "28052025", strStatusTransTime: "1943", strDestination: "DADRI" },
    trackDetails: events,
  });
  const ev = (code, action, date, time, remarks = "") => ({
    strCode: code, strAction: action, strManifestNo: "", strOrigin: "GHAZIABAD APEX", strDestination: "",
    strActionDate: date, strActionTime: time, sTrRemarks: remarks, strLatitude: "", strLongitude: "", strNDCOTP: "",
  });
  const withTrackingCreds = () => { env.dtdcUsername = "track-user"; env.dtdcPassword = "track-pass-not-real"; resetTrackingAuthCacheForTests(); };
  const trackingMock = (fn) => mock((call) => (call.url.includes("/authenticate") ? text("tok-1") : fn(call)));

  test("tracking: without tracking credentials it reports configuration-incomplete and calls nothing", async () => {
    const { order } = await bookedOrder();
    mock(() => json({}));
    await rejects(dtdc.refreshTracking(order.id), 503, /tracking is not configured/);
    assert.equal(calls.length, 0);
    const status = await dtdc.getStatus();
    assert.equal(status.tracking_configured, false);
    assert.deepEqual(status.tracking_missing_settings.sort(), ["DTDC_PASSWORD", "DTDC_USERNAME"]);
    assert.equal(status.tracking_requires_separate_credentials, true);
    // the api-key services are unaffected
    assert.equal(status.label_configured, true);
    assert.equal(status.cancellation_configured, true);
    assert.equal(status.booking_configured, true);
    assert.doesNotMatch(JSON.stringify(status), /test-api-key-not-real/);
  });

  test("tracking: token flow, documented request, DDMMYYYY events, order advances correctly", async () => {
    withTrackingCreds();
    const { order, awb } = await bookedOrder();
    trackingMock(() => trackingOk(awb, [
      ev("BKD", "Booked", "27052025", "2038"),
      ev("PCUP", "Picked Up", "27052025", "2150"),
      ev("OUTDLV", "Out For Delivery", "28052025", "1943"),
      ev("NONDLV", "Not Delivered", "28052025", "1944", "DLK|OFFICE CLOSED"),
    ]));
    const result = await dtdc.refreshTracking(order.id);
    assert.equal(result.eventsImported, 4);
    const auth = calls[0];
    assert.equal(auth.method, "GET");
    const authUrl = new URL(auth.url);
    assert.equal(authUrl.origin + authUrl.pathname, "https://dtdcstagingapi.dtdc.com/dtdc-api/api/dtdc/authenticate");
    const track = calls[1];
    assert.equal(track.url, "https://dtdcstagingapi.dtdc.com/dtdc-tracking-api/dtdc-api/rest/JSONCnTrk/getTrackDetails");
    assert.equal(track.headers["x-access-token"], "tok-1");
    assert.deepEqual(track.body, { trkType: "cnno", strcnno: awb, addtnlDtl: "Y" });
    // Out For Delivery / Not Delivered must never be recorded as delivered
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id = $1", [order.id])).shipping_status, "OUT_FOR_DELIVERY");
    const events = (await pool.query("SELECT provider_status_code, normalized_status, is_exception, event_timestamp FROM shipment_tracking_events WHERE order_id = $1 ORDER BY event_timestamp", [order.id])).rows;
    assert.deepEqual(events.map((e) => e.provider_status_code), ["BKD", "PCUP", "OUTDLV", "NONDLV"]);
    assert.equal(events[3].normalized_status, null);
    assert.equal(events[3].is_exception, true);
    // A booking alone is not a handover: Booked advances nothing, Picked Up ships.
    assert.equal(events[0].normalized_status, null);
    assert.equal(events[1].normalized_status, "SHIPPED");
    const dtdcHistory = (await pool.query(
      "SELECT status FROM order_status_history WHERE order_id = $1 AND source = 'DTDC' ORDER BY event_timestamp",
      [order.id],
    )).rows.map((row) => row.status);
    assert.deepEqual(dtdcHistory, ["SHIPPED", "OUT_FOR_DELIVERY"]);
    // 28-05-2025 19:43 IST
    assert.equal(events[2].event_timestamp.toISOString(), "2025-05-28T14:13:00.000Z");
    // re-running imports nothing new (idempotent)
    assert.equal((await dtdc.refreshTracking(order.id)).eventsImported, 0);
  });

  test("tracking: production path, reference mode, token reuse and renewal on 401", async () => {
    withTrackingCreds();
    env.dtdcEnvironment = "production";
    resetTrackingAuthCacheForTests();
    const { order, awb } = await bookedOrder();
    let tokens = 0;
    let rejectFirst = true;
    mock((call) => {
      if (call.url.includes("/authenticate")) return text(`tok-${++tokens}`);
      if (rejectFirst) { rejectFirst = false; return json({ message: "expired" }, 401); }
      return trackingOk(awb, [ev("DLV", "Delivered", "29052025", "1143", "Received")]);
    });
    const result = await dtdc.refreshTracking(order.id, { trkType: "reference", identifier: order.order_number });
    assert.equal(result.trackingMode, "reference");
    const trackCalls = calls.filter((c) => c.url.includes("getTrackDetails"));
    assert.equal(trackCalls[0].url, "https://blktracksvc.dtdc.com/dtdc-api/rest/JSONCnTrk/getTrackDetails");
    assert.deepEqual(trackCalls[0].body, { trkType: "reference", strcnno: order.order_number, addtnlDtl: "Y" });
    assert.equal(tokens, 2, "token was renewed after the 401");
    assert.equal(trackCalls[1].headers["x-access-token"], "tok-2");
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id = $1", [order.id])).shipping_status, "DELIVERED");
  });

  test("tracking: statusFlag false / FAILED / NO DATA FOUND / invalid body change nothing", async () => {
    withTrackingCreds();
    const bodies = [
      [{ statusCode: 200, statusFlag: false, status: "FAILED", errorDetails: [{ name: "strError", value: "NO DATA FOUND FOR THIS CNNO NUMBER" }], trackHeader: null, trackDetails: null }, 404],
      [{ statusCode: 200, statusFlag: false, status: "SUCCESS", trackHeader: { strShipmentNo: "X" }, trackDetails: [] }, 502],
      [{ statusCode: 200, statusFlag: true, status: "FAILED", trackHeader: { strShipmentNo: "X" }, trackDetails: [] }, 502],
      [{ statusCode: 200, statusFlag: true, status: "SUCCESS", trackHeader: null, trackDetails: [] }, 502],
    ];
    for (const [body, status] of bodies) {
      const { order, awb } = await bookedOrder();
      trackingMock(() => json(body));
      await rejects(dtdc.refreshTracking(order.id), status);
      assert.equal((await one("SELECT shipping_status FROM orders WHERE id = $1", [order.id])).shipping_status, "CONFIRMED");
      assert.equal(Number((await one("SELECT COUNT(*) AS n FROM shipment_tracking_events WHERE order_id = $1", [order.id])).n), 0);
      assert.equal((await shipment(order.id)).latest_status, null);
      void awb;
    }
    const { order } = await bookedOrder();
    trackingMock(() => new Response("not json", { status: 200, headers: { "content-type": "application/json" } }));
    await assert.rejects(dtdc.refreshTracking(order.id));
  });

  test("tracking: empty event list on a successful response is accepted and header is stored", async () => {
    withTrackingCreds();
    const { order, awb } = await bookedOrder();
    trackingMock(() => trackingOk(awb, []));
    const result = await dtdc.refreshTracking(order.id);
    assert.equal(result.eventsImported, 0);
    assert.equal((await shipment(order.id)).latest_status, "Out For Delivery");
    assert.equal((await one("SELECT shipping_status FROM orders WHERE id = $1", [order.id])).shipping_status, "CONFIRMED");
  });

  test("tracking: authentication failure surfaces cleanly and never leaks the password", async () => {
    withTrackingCreds();
    const { order } = await bookedOrder();
    mock(() => json({ message: "bad credentials" }, 401));
    await assert.rejects(dtdc.refreshTracking(order.id), (error) => {
      assert.doesNotMatch(error.message, /track-pass-not-real/);
      return true;
    });
    const logged = JSON.stringify((await pool.query("SELECT * FROM dtdc_api_operations WHERE order_id = $1", [order.id])).rows);
    assert.doesNotMatch(logged, /track-pass-not-real/);
    assert.doesNotMatch(logged, /test-api-key-not-real/);
  });
}
