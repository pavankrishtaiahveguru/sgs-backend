// Database-backed tests for product/variant shipping weights, package calculation
// and the weights that checkout sends to the courier.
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
  test("shipping weight database tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const orderService = require("../../src/services/orderService");
  const productService = require("../../src/services/productService");
  const originalFetch = globalThis.fetch;
  const sfx = randomBytes(4).toString("hex");
  const fx = {};
  const saved = {};
  const sku = () =>
    Array.from(randomBytes(5), (byte) => String.fromCharCode(65 + (byte % 26))).join("");
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const address = {
    recipient_name: "Test Buyer",
    mobile: "9000000001",
    address_line_1: "1 Test Street",
    city: "Kamareddy",
    state: "Telangana",
    postal_code: "503111",
  };

  async function makeProduct(name, { weight = 400, unit = "g", dims = null, variants = [] } = {}) {
    const slug = `${name}-${sfx}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const product = await one(
      `INSERT INTO products (name, slug, sku, category_id, price, stock, weight, weight_unit,
         package_length_cm, package_width_cm, package_height_cm, rapido_local_delivery_price, active)
       VALUES ($1,$2,$3,$4,500,10,$5,$6,$7,$8,$9,40,TRUE) RETURNING id, slug`,
      [name, slug, sku(), fx.categoryId, weight, weight ? unit : null, ...(dims || [null, null, null])],
    );
    const ids = [];
    for (const variant of variants) {
      const row = await one(
        `INSERT INTO product_variants (product_id, variant_name, size, sku, price, stock, active,
           weight, weight_unit, package_length_cm, package_width_cm, package_height_cm)
         VALUES ($1,$2,$2,$3,500,10,TRUE,$4,$5,$6,$7,$8) RETURNING id`,
        [product.id, variant.name, sku(), variant.weight ?? null, variant.weight ? variant.unit || "g" : null,
          ...(variant.dims || [null, null, null])],
      );
      await pool.query("INSERT INTO inventory (variant_id) VALUES ($1) ON CONFLICT DO NOTHING", [row.id]);
      ids.push(row.id);
    }
    return { ...product, variantIds: ids };
  }

  // Delhivery is priced from a prepared quote, so no network call is made. The
  // quote is only honoured when its weight equals the server-computed chargeable
  // weight, which makes it a precise probe of that weight.
  const delhiveryAt = async (items, grams) => {
    const quote = await orderService.buildQuote(
      null,
      { items, address },
      pool,
      {
        requireDeliveryService: false,
        preparedDelhiveryQuote: {
          destinationPincode: "503111",
          totalWeightGrams: grams,
          result: { available: true, amount: "91.00", reason: null },
        },
      },
    );
    return quote.deliveryOptions.find((option) => option.service === "DELHIVERY_SURFACE");
  };

  test.before(async () => {
    fx.categoryId = (
      await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [`Cat ${sfx}`, `cat-${sfx}`])
    ).id;
    fx.adminId = (
      await one("INSERT INTO admins (name, email, password_hash) VALUES ($1,$2,'x') RETURNING id", [
        "W Admin", `w-${sfx}@example.test`,
      ])
    ).id;
    for (const key of [
      "shippingPackagingWeightGrams",
      "delhiveryVolumetricDivisor",
      "delhiveryWeightRoundingGrams",
    ]) saved[key] = env[key];
    globalThis.fetch = async () => {
      throw new Error("no real carrier requests in tests");
    };
  });
  test.afterEach(() => Object.assign(env, saved));
  test.after(async () => {
    globalThis.fetch = originalFetch;
    await pool.end();
  });

  test("migration 044 keeps existing weights and constrains the new columns", async () => {
    const legacy = await makeProduct(`Legacy`, { weight: 120 });
    const row = await one("SELECT weight, weight_unit, package_length_cm FROM products WHERE id=$1", [legacy.id]);
    assert.equal(Number(row.weight), 120);
    assert.equal(row.package_length_cm, null);
    await assert.rejects(
      pool.query("UPDATE products SET package_length_cm = 10 WHERE id = $1", [legacy.id]),
      /products_package_dimensions_check/,
    );
    await assert.rejects(
      pool.query("UPDATE products SET package_length_cm=-1, package_width_cm=1, package_height_cm=1 WHERE id = $1", [legacy.id]),
      /products_package_dimensions_check/,
    );
    const product = await makeProduct("Constrained", { variants: [{ name: "S" }] });
    await assert.rejects(
      pool.query("UPDATE product_variants SET weight = 5 WHERE id = $1", [product.variantIds[0]]),
      /product_variants_weight_pair_check/,
    );
    await assert.rejects(
      pool.query("UPDATE product_variants SET weight = 0, weight_unit='g' WHERE id = $1", [product.variantIds[0]]),
      /product_variants_weight_positive_check/,
    );
  });

  test("checkout weight: variant weight, parent fallback, quantities and several products", async () => {
    const set = await makeProduct("Set", {
      weight: 400,
      variants: [{ name: "Small", weight: 150 }, { name: "Medium", weight: 0.25, unit: "kg" }, { name: "Large" }],
    });
    const [small, medium, large] = set.variantIds;
    const withVariant = (id, quantity) => [{ slug: set.slug, variant_id: id, quantity }];
    assert.equal((await delhiveryAt(withVariant(small, 2), 300)).available, true);
    assert.equal((await delhiveryAt(withVariant(medium, 1), 250)).available, true);
    // No variant weight: the parent's 400 g applies (not added to anything).
    assert.equal((await delhiveryAt(withVariant(large, 1), 400)).available, true);
    assert.equal((await delhiveryAt(withVariant(small, 2), 550)).available, false);
    const a = await makeProduct("ProdA", { weight: 200 });
    const b = await makeProduct("ProdB", { weight: 350 });
    const cart = [{ slug: a.slug, quantity: 2 }, { slug: b.slug, quantity: 1 }];
    assert.equal((await delhiveryAt(cart, 750)).available, true);
    assert.equal((await delhiveryAt(cart, 751)).available, false);
  });

  test("checkout weight: packaging, volumetric divisor and rounding come from configuration", async () => {
    const boxed = await makeProduct("Boxed", { weight: 150, dims: [30, 20, 10] });
    const items = [{ slug: boxed.slug, quantity: 1 }];
    // Dimensions are known but no divisor is configured: no quote on actual weight.
    const noDivisor = await orderService.buildQuote(
      null,
      { items, address },
      pool,
      { requireDeliveryService: false },
    );
    const noDivisorOption = noDivisor.deliveryOptions.find((entry) => entry.service === "DELHIVERY_SURFACE");
    assert.equal(noDivisorOption.available, false);
    assert.match(noDivisorOption.reason, /volumetric divisor is not configured/);
    env.delhiveryVolumetricDivisor = "5000";
    env.shippingPackagingWeightGrams = "50";
    assert.equal((await delhiveryAt(items, 1200)).available, true); // volumetric 1200 > actual 200
    env.shippingPackagingWeightGrams = undefined;
    assert.equal((await delhiveryAt(items, 1200)).available, true);
    assert.equal((await delhiveryAt(items, 150)).available, false);
    env.delhiveryWeightRoundingGrams = "500";
    assert.equal((await delhiveryAt(items, 1500)).available, true);
  });

  test("product retrieval returns variant shipping fields as numbers and null for inheriting variants", async () => {
    const productRepository = require("../../src/repositories/productRepository");
    const product = await makeProduct("Retrieval", {
      weight: 1.5,
      unit: "kg",
      dims: [30, 20, 10],
      variants: [
        { name: "Own", weight: 400, unit: "g", dims: [10.5, 10, 5] },
        { name: "Inherit" },
      ],
    });
    const loaded = await productRepository.getProductById(product.id, { includeAdminFields: true });
    assert.deepEqual(
      [loaded.weight, loaded.weight_unit, loaded.package_length_cm],
      [1.5, "kg", 30],
    );
    const own = loaded.variants.find((variant) => variant.variant_name === "Own");
    const inherit = loaded.variants.find((variant) => variant.variant_name === "Inherit");
    assert.deepEqual(
      [own.weight, own.weight_unit, own.package_length_cm, own.package_width_cm, own.package_height_cm],
      [400, "g", 10.5, 10, 5],
    );
    assert.deepEqual(
      [inherit.weight, inherit.weight_unit, inherit.package_length_cm, inherit.package_width_cm, inherit.package_height_cm],
      [null, null, null, null, null],
    );
  });

  test("a missing product weight makes Delhivery unavailable and names the product", async () => {
    const heavy = await makeProduct("Heavy", { weight: 300 });
    const bare = await makeProduct("Bare Product", { weight: null });
    const quote = await orderService.buildQuote(
      null,
      { items: [{ slug: heavy.slug, quantity: 1 }, { slug: bare.slug, quantity: 1 }], address },
      pool,
      { requireDeliveryService: false },
    );
    const option = quote.deliveryOptions.find((entry) => entry.service === "DELHIVERY_SURFACE");
    assert.equal(option.available, false);
    assert.match(option.reason, /Bare Product/);
    assert.equal(quote.shipmentWeightGrams, null);
    await assert.rejects(
      orderService.buildQuote(
        null,
        { items: [{ slug: bare.slug, quantity: 1 }], address, delivery_service: "DELHIVERY_SURFACE" },
        pool,
        { requireDeliveryService: true },
      ),
      (error) => error.statusCode === 409,
    );
  });

  test("client-supplied weight, shipping price or a mismatched prepared quote cannot change the charge", async () => {
    const product = await makeProduct("Tamper", { weight: 300 });
    const input = {
      items: [{ slug: product.slug, quantity: 1, weight: 1, package_weight_grams: 1 }],
      address,
      package_weight_grams: 1,
      shipping_amount: "1.00",
      delivery_service: "RAPIDO_LOCAL",
    };
    const quote = await orderService.buildQuote(null, input, pool, { requireDeliveryService: false });
    assert.equal(quote.shipmentWeightGrams, 300);
    // A prepared quote computed for another weight is discarded, never trusted.
    const stale = await orderService.buildQuote(null, input, pool, {
      requireDeliveryService: false,
      preparedDelhiveryQuote: {
        destinationPincode: "503111",
        totalWeightGrams: 1,
        result: { available: true, amount: "1.00", reason: null },
      },
    });
    const option = stale.deliveryOptions.find((entry) => entry.service === "DELHIVERY_SURFACE");
    assert.equal(option.available, false);
    assert.equal(option.amount ?? null, null);
    // Another destination pincode invalidates it as well.
    const moved = await orderService.buildQuote(null, { ...input, address: { ...address, postal_code: "500001" } }, pool, {
      requireDeliveryService: false,
      preparedDelhiveryQuote: {
        destinationPincode: "503111",
        totalWeightGrams: 300,
        result: { available: true, amount: "1.00", reason: null },
      },
    });
    assert.equal(
      moved.deliveryOptions.find((entry) => entry.service === "DELHIVERY_SURFACE").available,
      false,
    );
  });

  test("DTDC services stay unavailable: no divisor or rate is invented", async () => {
    const product = await makeProduct("DtdcProbe", { weight: 300, dims: [10, 10, 10] });
    env.dtdcVolumetricDivisor = "5000";
    const quote = await orderService.buildQuote(
      null,
      { items: [{ slug: product.slug, quantity: 1 }], address },
      pool,
      { requireDeliveryService: false },
    );
    for (const service of ["DTDC_STANDARD"]) {
      const option = quote.deliveryOptions.find((entry) => entry.service === service);
      assert.equal(option.available, false);
    }
    delete env.dtdcVolumetricDivisor;
  });

  const baseInput = (over = {}) => ({
    name: `Admin ${sfx} ${randomBytes(2).toString("hex")}`,
    category_id: fx.categoryId,
    price: 100,
    weight: 200,
    weight_unit: "g",
    sku: sku(),
    stock: 5,
    active: true,
    variants: [],
    images: [],
    ...over,
  });

  test("admin create/edit: dimensions and variant shipping info are saved and validated", async () => {
    const created = await productService.createProduct({
      ...baseInput({ package_length_cm: 12, package_width_cm: 8, package_height_cm: 4 }),
      variants: [
        { variant_name: "Small", size: "S", price: 100, stock: 3, active: true, weight: 150, weight_unit: "g" },
        { variant_name: "Large", size: "L", price: 120, stock: 3, active: true,
          package_length_cm: 20, package_width_cm: 10, package_height_cm: 5 },
      ],
    });
    assert.equal(created.package_length_cm, 12);
    const [small, large] = created.variants;
    assert.equal(Number(small.weight), 150);
    assert.equal(large.weight, null);
    assert.equal(Number(large.package_length_cm), 20);

    // Editing only the price keeps weight and dimensions (and variant shipping).
    const edited = await productService.updateProduct(created.id, {
      price: 110,
      variants: created.variants.map((v) => ({
        id: v.id, variant_name: v.variant_name, size: v.size, price: Number(v.price),
        stock: v.stock, active: true, previous_stock: v.stock,
      })),
    }, fx.adminId);
    assert.equal(edited.package_width_cm, 8);
    assert.equal(Number(edited.variants.find((v) => v.id === small.id).weight), 150);

    // Explicit null clears; new values replace.
    const changed = await productService.updateProduct(created.id, {
      package_length_cm: null, package_width_cm: null, package_height_cm: null,
      variants: created.variants.map((v) => ({
        id: v.id, variant_name: v.variant_name, size: v.size, price: Number(v.price),
        stock: v.stock, active: true, previous_stock: v.stock,
        ...(v.id === small.id ? { weight: 0.3, weight_unit: "kg" } : {}),
      })),
    }, fx.adminId);
    assert.equal(changed.package_length_cm, null);
    assert.equal(Number(changed.variants.find((v) => v.id === small.id).weight), 0.3);
    assert.equal(changed.variants.find((v) => v.id === small.id).weight_unit, "kg");
  });

  test("admin validation: partial dimensions, weight without unit and legacy products", async () => {
    await assert.rejects(
      productService.createProduct(baseInput({ package_length_cm: 5 })),
      (error) => error.statusCode === 400 && /Shipping information/.test(error.message),
    );
    await assert.rejects(
      productService.createProduct(baseInput({
        variants: [{ variant_name: "V", size: "V", price: 1, stock: 1, active: true, weight: 100 }],
      })),
      (error) => error.statusCode === 400 && error.errors?.some((e) => e.field === "variants.0.weight_unit"),
    );
    const legacy = await makeProduct("LegacyEdit", { weight: 90 });
    const updated = await productService.updateProduct(legacy.id, { price: 130 }, fx.adminId);
    assert.equal(Number(updated.weight), 90);
    await assert.rejects(
      productService.updateProduct(legacy.id, { package_height_cm: 4 }, fx.adminId),
      (error) => error.statusCode === 400,
    );
  });
}
