// Database-backed tests for category product counts (public vs admin) and the
// public category-banner active-category rule.
//
// Like the other test/db files, these run ONLY against a dedicated test/staging
// PostgreSQL database with all migrations applied (SGS_TEST_DATABASE_URL), and
// are skipped otherwise:
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db/categoryCounts.db.test.js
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
  test("category counts database integration tests", { skip: problem }, () => {});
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
  const categoryRepository = require("../../src/repositories/categoryRepository");
  const categoryService = require("../../src/services/categoryService");
  const bannerService = require("../../src/services/bannerService");

  const sfx = randomBytes(4).toString("hex");
  const usedSkus = new Set();
  const randomSku = () => {
    let sku;
    do {
      sku = Array.from(randomBytes(5), (b) => String.fromCharCode(65 + (b % 26))).join("");
    } while (usedSkus.has(sku));
    usedSkus.add(sku);
    return sku;
  };
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const fx = {};
  let n = 0;
  const product = async ({ category = fx.cat, sub = null, active = true, stock = 5, variants = [] } = {}) => {
    n += 1;
    const row = await one(
      `INSERT INTO products (name, slug, sku, category_id, subcategory_id, price, stock, active)
       VALUES ($1, $2, $3, $4, $5, 10, $6, $7) RETURNING id`,
      [`cnt ${n}`, `cnt-${sfx}-${n}`, randomSku(), category.id, sub ? sub.id : null, stock, active],
    );
    for (const [i, variant] of variants.entries()) {
      await pool.query(
        `INSERT INTO product_variants (product_id, variant_name, stock, active, display_order)
         VALUES ($1, $2, $3, $4, $5)`,
        [row.id, `v${i}`, variant.stock, variant.active ?? true, i],
      );
    }
    return row.id;
  };
  const publicRow = async (id) =>
    (await categoryRepository.getActiveCategories()).find((c) => c.id === id);
  const adminRow = async (id) =>
    (await categoryRepository.getAllCategories()).find((c) => c.id === id);

  test.before(async () => {
    fx.cat = await one("INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id", [`Cnt ${sfx}`, `cnt-${sfx}`]);
    fx.off = await one("INSERT INTO categories (name, slug, active) VALUES ($1, $2, FALSE) RETURNING id", [`Cnt off ${sfx}`, `cnt-off-${sfx}`]);
    fx.subOn = await one("INSERT INTO subcategories (category_id, name, slug) VALUES ($1, 'On', $2) RETURNING id", [fx.cat.id, `on-${sfx}`]);
    fx.subOff = await one("INSERT INTO subcategories (category_id, name, slug, active) VALUES ($1, 'Off', $2, FALSE) RETURNING id", [fx.cat.id, `off-${sfx}`]);
  });
  test.after(async () => {
    await pool.query("DELETE FROM hero_banners WHERE category_id = ANY($1::UUID[])", [[fx.cat.id, fx.off.id]]);
    await pool.query("DELETE FROM products WHERE slug LIKE $1", [`cnt-${sfx}-%`]);
    await pool.query("DELETE FROM subcategories WHERE category_id = $1", [fx.cat.id]);
    await pool.query("DELETE FROM categories WHERE id = ANY($1::UUID[])", [[fx.cat.id, fx.off.id]]);
    await pool.end();
  });

  test("an empty category counts zero", async () => {
    const row = await publicRow(fx.cat.id);
    assert.equal(row.products_count, 0);
    assert.equal(row.available_products_count, 0);
  });

  test("public counts exclude inactive products; admin counts keep them", async () => {
    await product({ active: true, stock: 5 });
    await product({ active: false, stock: 5 });
    const pub = await publicRow(fx.cat.id);
    const admin = await adminRow(fx.cat.id);
    assert.equal(pub.products_count, 1);
    assert.equal(admin.products_count, 2);
  });

  test("out-of-stock products are visible but not available", async () => {
    await product({ stock: 0 });
    const pub = await publicRow(fx.cat.id);
    assert.equal(pub.products_count, 2); // 1 earlier in-stock + this one
    assert.equal(pub.available_products_count, 1);
  });

  test("variants decide availability and a product is counted once", async () => {
    await product({ stock: 0, variants: [{ stock: 3 }, { stock: 4 }, { stock: 0 }] }); // available via variants
    await product({ stock: 99, variants: [{ stock: 0 }, { stock: 2, active: false }] }); // base stock ignored; no sellable variant
    const pub = await publicRow(fx.cat.id);
    assert.equal(pub.products_count, 4); // not multiplied by variant rows
    assert.equal(pub.available_products_count, 2); // earlier in-stock + variant product
  });

  test("products under an inactive subcategory are not counted publicly", async () => {
    await product({ sub: fx.subOn });
    await product({ sub: fx.subOff });
    const pub = await publicRow(fx.cat.id);
    assert.equal(pub.products_count, 5);
    const admin = await adminRow(fx.cat.id);
    assert.equal(admin.products_count, 7);
  });

  test("public count matches what the public product list returns", async () => {
    const productService = require("../../src/services/productService");
    const list = await productService.listPublicProducts({
      scope_category_id: fx.cat.id,
      availability: ["in_stock", "out_of_stock"],
      limit: 100,
    });
    const pub = await publicRow(fx.cat.id);
    assert.equal(list.pagination.total, pub.products_count);
    const inStock = await productService.listPublicProducts({
      scope_category_id: fx.cat.id,
      availability: ["in_stock"],
      limit: 100,
    });
    assert.equal(inStock.pagination.total, pub.available_products_count);
  });

  test("by-slug lookups: public count vs admin count", async () => {
    const pub = await categoryService.getCategoryBySlug(`cnt-${sfx}`);
    const admin = await categoryService.getCategoryBySlug(`cnt-${sfx}`, { includeInactive: true });
    assert.equal(pub.products_count, 5);
    assert.equal(admin.products_count, 7);
  });

  test("inactive category: no public banners (404), admin listing still sees them", async () => {
    await pool.query(
      `INSERT INTO hero_banners (type, category_id, position, display_order, title, desktop_image, mobile_image)
       VALUES ('CATEGORY', $1, 1, 1, 'b', '/x', '/y'), ('CATEGORY', $2, 1, 1, 'b', '/x', '/y')`,
      [fx.cat.id, fx.off.id],
    );
    assert.equal((await bannerService.listVisibleCategory(fx.cat.id)).length, 1);
    await assert.rejects(bannerService.listVisibleCategory(fx.off.id), (e) => e.statusCode === 404);
    const admin = await bannerService.listAdmin();
    assert.equal(admin.filter((b) => b.category_id === fx.off.id).length, 1);
    await pool.query("UPDATE categories SET active = TRUE WHERE id = $1", [fx.off.id]);
    assert.equal((await bannerService.listVisibleCategory(fx.off.id)).length, 1);
    await pool.query("UPDATE categories SET active = FALSE WHERE id = $1", [fx.off.id]);
  });
}
