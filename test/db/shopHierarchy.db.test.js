// Database-backed tests for Shop filter hierarchy validation and the nested
// subcategory facet.
//
// Like the other test/db files, these run ONLY against a dedicated test/staging
// PostgreSQL database with all migrations applied (SGS_TEST_DATABASE_URL), and
// are skipped otherwise:
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db/shopHierarchy.db.test.js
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
  test("shop hierarchy database integration tests", { skip: problem }, () => {});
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
  const productService = require("../../src/services/productService");
  const productRepository = require("../../src/repositories/productRepository");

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
  const product = async (cat, sub, nested) => {
    n += 1;
    await pool.query(
      `INSERT INTO products (name, slug, sku, category_id, subcategory_id, nested_subcategory_id, price, stock)
       VALUES ($1, $2, $3, $4, $5, $6, 10, 5)`,
      [`hier ${n}`, `hier-${sfx}-${n}`, randomSku(), cat.id, sub ? sub.id : null, nested ? nested.id : null],
    );
  };
  const list = (filters) =>
    productService.listPublicProducts({ availability: ["in_stock", "out_of_stock"], limit: 100, ...filters });
  const bad = (promise, pattern) =>
    assert.rejects(promise, (e) => {
      assert.equal(e.statusCode, 400, e.message);
      assert.match(e.message, pattern);
      return true;
    });

  test.before(async () => {
    const cat = (k) => one("INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id", [`H${k} ${sfx}`, `h${k}-${sfx}`]);
    fx.c1 = await cat(1);
    fx.c2 = await cat(2);
    const sub = (c, k, active = true) =>
      one("INSERT INTO subcategories (category_id, name, slug, active) VALUES ($1, $2, $3, $4) RETURNING id", [c.id, `S${k}`, `s${k}-${sfx}`, active]);
    fx.s1 = await sub(fx.c1, 1);
    fx.s2 = await sub(fx.c2, 2);
    fx.s3 = await sub(fx.c1, 3);
    const nest = (s, k, active = true) =>
      one("INSERT INTO nested_subcategories (subcategory_id, name, slug, active) VALUES ($1, $2, $3, $4) RETURNING id", [s.id, `N${k}`, `n${k}-${sfx}`, active]);
    fx.n1 = await nest(fx.s1, 1);
    fx.n1b = await nest(fx.s1, "1b", false);
    fx.n2 = await nest(fx.s2, 2);
    await product(fx.c1, fx.s1, fx.n1);
    await product(fx.c1, fx.s1, fx.n1);
    await product(fx.c1, fx.s1, null);
    await product(fx.c2, fx.s2, fx.n2);
  });
  test.after(async () => {
    await pool.query("DELETE FROM products WHERE slug LIKE $1", [`hier-${sfx}-%`]);
    await pool.query("DELETE FROM nested_subcategories WHERE subcategory_id IN (SELECT id FROM subcategories WHERE category_id = ANY($1::UUID[]))", [[fx.c1.id, fx.c2.id]]);
    await pool.query("DELETE FROM subcategories WHERE category_id = ANY($1::UUID[])", [[fx.c1.id, fx.c2.id]]);
    await pool.query("DELETE FROM categories WHERE id = ANY($1::UUID[])", [[fx.c1.id, fx.c2.id]]);
    await pool.end();
  });

  test("valid hierarchies filter correctly", async () => {
    assert.equal((await list({ category: [fx.c1.id] })).pagination.total, 3);
    assert.equal((await list({ category: [fx.c1.id, fx.c2.id] })).pagination.total, 4);
    assert.equal((await list({ category: [fx.c1.id], subcategory: [fx.s1.id] })).pagination.total, 3);
    assert.equal((await list({ category: [fx.c1.id], subcategory: [fx.s1.id], nested_subcategory: [fx.n1.id] })).pagination.total, 2);
    assert.equal((await list({ subcategory: [fx.s1.id, fx.s2.id], nested_subcategory: [fx.n1.id, fx.n2.id] })).pagination.total, 3);
    // a subcategory with no products is valid and simply empty
    assert.equal((await list({ category: [fx.c1.id], subcategory: [fx.s3.id] })).pagination.total, 0);
  });

  test("subcategory from another category is rejected, not silently empty", async () => {
    await bad(list({ category: [fx.c1.id], subcategory: [fx.s2.id] }), /does not belong to the selected category/);
    await bad(list({ category: [fx.c1.id], subcategory: [fx.s1.id, fx.s2.id] }), /does not belong/);
    await bad(list({ scope_category_id: fx.c1.id, subcategory: [fx.s2.id] }), /does not belong/);
  });

  test("nested from another subcategory, inactive, unknown or parentless is rejected", async () => {
    await bad(list({ subcategory: [fx.s1.id], nested_subcategory: [fx.n2.id] }), /does not belong to the selected subcategory/);
    await bad(list({ subcategory: [fx.s1.id], nested_subcategory: [fx.n1b.id] }), /not found/);
    await bad(list({ subcategory: [fx.s1.id], nested_subcategory: [randomUUID()] }), /not found/);
    await bad(list({ nested_subcategory: [fx.n1.id] }), /Select a subcategory/);
    await bad(list({ subcategory: [randomUUID()] }), /not found/);
  });

  test("facets expose nested subcategories with visible-product counts", async () => {
    const facets = await productRepository.getProductFilterFacets({});
    const mine = facets.nestedSubcategories.filter((row) => [fx.n1.id, fx.n2.id, fx.n1b.id].includes(row.id));
    assert.deepEqual(
      mine.map((row) => [row.id, row.subcategory_id, row.category_id, row.products_count]).sort(),
      [
        [fx.n1.id, fx.s1.id, fx.c1.id, 2],
        [fx.n2.id, fx.s2.id, fx.c2.id, 1],
      ].sort(),
    );
    const scoped = await productRepository.getProductFilterFacets({ categoryId: fx.c1.id });
    assert.ok(scoped.nestedSubcategories.every((row) => row.category_id === fx.c1.id));
  });
}
