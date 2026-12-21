// Database-backed tests for the Category -> Subcategory -> Nested subcategory
// hierarchy (migration 042).
//
// Like the other test/db files, these run ONLY against a dedicated test/staging
// PostgreSQL database with all migrations applied (SGS_TEST_DATABASE_URL), and
// are skipped otherwise:
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db/nestedSubcategories.db.test.js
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
  test("nested subcategory database integration tests", { skip: problem }, () => {});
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
  const nestedService = require("../../src/services/nestedSubcategoryService");
  const productService = require("../../src/services/productService");
  const categoryService = require("../../src/services/categoryService");

  const sfx = randomBytes(4).toString("hex");
  const fx = {};
  let sequence = 0;

  const usedSkus = new Set();
  const randomSku = () => {
    let sku;
    do {
      sku = Array.from(randomBytes(5), (byte) =>
        String.fromCharCode(65 + (byte % 26)),
      ).join("");
    } while (usedSkus.has(sku));
    usedSkus.add(sku);
    return sku;
  };
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const rejects = (promise, status, pattern) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.statusCode ?? error.status, status, error.message);
      if (pattern) assert.match(error.message, pattern);
      return true;
    });

  async function makeProduct(overrides = {}) {
    sequence += 1;
    return productService.createProduct({
      name: `Nested Test Product ${sfx} ${sequence}`,
      slug: "",
      description: null,
      short_description: null,
      category_id: fx.category.id,
      subcategory_id: fx.earrings.id,
      nested_subcategory_id: null,
      price: 100,
      original_price: null,
      weight: 50,
      weight_unit: "g",
      rapido_local_delivery_price: null,
      sku: randomSku(),
      stock: 5,
      active: true,
      featured: false,
      popular: false,
      bestseller: false,
      is_new: false,
      sale: false,
      badges: [],
      images: [],
      variants: [],
      ...overrides,
    });
  }

  const listIds = async (filters) =>
    (
      await productService.listPublicProducts({
        scope_category_id: fx.category.id,
        limit: 100,
        availability: undefined,
        ...filters,
      })
    ).products.map((product) => product.id);

  test.before(async () => {
    fx.category = await one(
      `INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id`,
      [`Nested Cat ${sfx}`, `nested-cat-${sfx}`],
    );
    fx.otherCategory = await one(
      `INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id`,
      [`Nested Other Cat ${sfx}`, `nested-other-cat-${sfx}`],
    );
    fx.earrings = await one(
      `INSERT INTO subcategories (category_id, name, slug) VALUES ($1, 'Earrings', 'earrings') RETURNING id`,
      [fx.category.id],
    );
    fx.necklaces = await one(
      `INSERT INTO subcategories (category_id, name, slug) VALUES ($1, 'Necklaces', 'necklaces') RETURNING id`,
      [fx.category.id],
    );
    fx.foreignSub = await one(
      `INSERT INTO subcategories (category_id, name, slug) VALUES ($1, 'Foreign', 'foreign') RETURNING id`,
      [fx.otherCategory.id],
    );
  });

  test.after(async () => {
    await pool.query("DELETE FROM products WHERE category_id = ANY($1::UUID[])", [
      [fx.category.id, fx.otherCategory.id],
    ]);
    await pool.query(
      "DELETE FROM nested_subcategories WHERE subcategory_id = ANY($1::UUID[])",
      [[fx.earrings.id, fx.necklaces.id, fx.foreignSub.id]],
    );
    await pool.query("DELETE FROM subcategories WHERE category_id = ANY($1::UUID[])", [
      [fx.category.id, fx.otherCategory.id],
    ]);
    await pool.query("DELETE FROM categories WHERE id = ANY($1::UUID[])", [
      [fx.category.id, fx.otherCategory.id],
    ]);
    await pool.end();
  });

  test("creates, reads, lists, updates and reorders nested subcategories", async () => {
    const jhumkas = await nestedService.createNestedSubcategory({
      subcategory_id: fx.earrings.id,
      name: "Jhumkas",
      slug: "",
      description: "",
      image: null,
      display_order: 2,
      active: true,
    });
    fx.jhumkas = jhumkas;
    assert.equal(jhumkas.slug, "jhumkas");
    assert.equal(jhumkas.subcategory_id, fx.earrings.id);
    // Main category is derived through the parent subcategory.
    assert.equal(jhumkas.category_id, fx.category.id);

    fx.studs = await nestedService.createNestedSubcategory({
      subcategory_id: fx.earrings.id,
      name: "Stud Earrings",
      display_order: 1,
    });
    fx.inactive = await nestedService.createNestedSubcategory({
      subcategory_id: fx.earrings.id,
      name: "Retired Style",
      active: false,
      display_order: 3,
    });
    fx.chokers = await nestedService.createNestedSubcategory({
      subcategory_id: fx.necklaces.id,
      name: "Choker Sets",
    });

    const fetched = await nestedService.getNestedSubcategory(jhumkas.id);
    assert.equal(fetched.name, "Jhumkas");

    const admin = await nestedService.listNestedSubcategories({
      subcategory_id: fx.earrings.id,
    });
    assert.deepEqual(
      admin.map((item) => item.name),
      ["Stud Earrings", "Jhumkas", "Retired Style"],
    );

    const updated = await nestedService.updateNestedSubcategory(jhumkas.id, {
      name: "Jhumka Earrings",
      description: "Classic jhumkas",
    });
    assert.equal(updated.name, "Jhumka Earrings");
    assert.equal(updated.slug, "jhumka-earrings");
    assert.equal(updated.description, "Classic jhumkas");

    await nestedService.reorderNestedSubcategories([
      { id: fx.jhumkas.id, display_order: 0 },
    ]);
    assert.equal((await nestedService.getNestedSubcategory(jhumkas.id)).display_order, 0);
  });

  test("rejects duplicates, unknown parents and invalid moves", async () => {
    await rejects(
      nestedService.createNestedSubcategory({
        subcategory_id: fx.earrings.id,
        name: "JHUMKA EARRINGS",
      }),
      409,
    );
    await rejects(
      nestedService.createNestedSubcategory({
        subcategory_id: fx.earrings.id,
        name: "Different Name",
        slug: "stud-earrings",
      }),
      409,
    );
    await rejects(
      nestedService.createNestedSubcategory({
        subcategory_id: randomUUID(),
        name: "Orphan",
      }),
      404,
      /Subcategory not found/,
    );
    // The same name is allowed under a different subcategory.
    const sameName = await nestedService.createNestedSubcategory({
      subcategory_id: fx.necklaces.id,
      name: "Stud Earrings",
    });
    assert.equal(sameName.subcategory_id, fx.necklaces.id);
    await pool.query("DELETE FROM nested_subcategories WHERE id = $1", [sameName.id]);
  });

  test("database rejects inconsistent product hierarchies", async () => {
    // nested set but no subcategory
    await assert.rejects(
      pool.query(
        `INSERT INTO products (name, slug, sku, category_id, subcategory_id, nested_subcategory_id, price)
         VALUES ('x', $1, $4, $2, NULL, $3, 10)`,
        [`bad-${sfx}-1`, fx.category.id, fx.jhumkas.id, randomSku()],
      ),
      (error) => error.code === "23514",
    );
    // nested under another subcategory than the product's
    await assert.rejects(
      pool.query(
        `INSERT INTO products (name, slug, sku, category_id, subcategory_id, nested_subcategory_id, price)
         VALUES ('x', $1, $5, $2, $3, $4, 10)`,
        [`bad-${sfx}-2`, fx.category.id, fx.necklaces.id, fx.jhumkas.id, randomSku()],
      ),
      (error) => error.code === "23503",
    );
  });

  test("product create/update validate and persist the hierarchy", async () => {
    const plain = await makeProduct();
    fx.plain = plain;
    assert.equal(plain.nested_subcategory_id, null);
    assert.equal(plain.nested_subcategory, null);

    const withNested = await makeProduct({ nested_subcategory_id: fx.jhumkas.id });
    fx.withNested = withNested;
    assert.equal(withNested.nested_subcategory_id, fx.jhumkas.id);
    assert.equal(withNested.nested_subcategory.slug, "jhumka-earrings");

    // nested belonging to a different subcategory
    await rejects(
      makeProduct({ nested_subcategory_id: fx.chokers.id }),
      400,
      /does not belong/,
    );
    // nested without subcategory
    await rejects(
      makeProduct({ subcategory_id: null, nested_subcategory_id: fx.jhumkas.id }),
      400,
    );
    // unrelated subcategory for the category
    await rejects(
      makeProduct({ subcategory_id: fx.foreignSub.id }),
      400,
    );

    // assign on update, then unrelated edit keeps it
    const assigned = await productService.updateProduct(plain.id, {
      nested_subcategory_id: fx.studs.id,
    });
    assert.equal(assigned.nested_subcategory_id, fx.studs.id);
    const renamed = await productService.updateProduct(plain.id, {
      short_description: "touch",
    });
    assert.equal(renamed.nested_subcategory_id, fx.studs.id);

    // moving to another subcategory without choosing a nested one clears it
    const moved = await productService.updateProduct(plain.id, {
      subcategory_id: fx.necklaces.id,
    });
    assert.equal(moved.subcategory_id, fx.necklaces.id);
    assert.equal(moved.nested_subcategory_id, null);

    // explicit mismatch on update is rejected
    await rejects(
      productService.updateProduct(plain.id, {
        subcategory_id: fx.necklaces.id,
        nested_subcategory_id: fx.jhumkas.id,
      }),
      400,
    );

    // clearing with null works
    const cleared = await productService.updateProduct(withNested.id, {
      nested_subcategory_id: null,
    });
    assert.equal(cleared.nested_subcategory_id, null);
    await productService.updateProduct(withNested.id, {
      nested_subcategory_id: fx.jhumkas.id,
    });
  });

  test("storefront filtering by category, subcategory and nested subcategory", async () => {
    const inInactive = await makeProduct({ nested_subcategory_id: fx.inactive.id });
    const onNecklaces = await makeProduct({ subcategory_id: fx.necklaces.id });

    const category = await listIds({});
    assert.ok(category.includes(fx.withNested.id));
    assert.ok(category.includes(fx.plain.id));
    assert.ok(category.includes(onNecklaces.id));

    // Subcategory view includes products with and without a nested subcategory.
    const earrings = await listIds({ scope_subcategory_id: fx.earrings.id });
    assert.ok(earrings.includes(fx.withNested.id));
    assert.ok(earrings.includes(inInactive.id));
    assert.ok(!earrings.includes(onNecklaces.id));

    // Nested view only returns that nested subcategory's products.
    const jhumkas = await listIds({
      scope_subcategory_id: fx.earrings.id,
      scope_nested_subcategory_id: fx.jhumkas.id,
    });
    assert.deepEqual(jhumkas, [fx.withNested.id]);

    // The non-scope parameter behaves the same.
    const viaFilter = await listIds({
      scope_category_id: fx.category.id,
      subcategory_id: fx.earrings.id,
      nested_subcategory_id: fx.jhumkas.id,
    });
    assert.deepEqual(viaFilter, [fx.withNested.id]);

    // Mismatched nested/subcategory is rejected, not silently empty.
    await rejects(
      listIds({
        scope_subcategory_id: fx.necklaces.id,
        scope_nested_subcategory_id: fx.jhumkas.id,
      }),
      400,
    );
    // Nested from another category's tree is rejected.
    await rejects(
      productService.listPublicProducts({
        scope_category_id: fx.otherCategory.id,
        scope_subcategory_id: fx.earrings.id,
        scope_nested_subcategory_id: fx.jhumkas.id,
      }),
      400,
    );
    // Inactive nested subcategories are not selectable on the storefront.
    await rejects(
      listIds({
        scope_subcategory_id: fx.earrings.id,
        scope_nested_subcategory_id: fx.inactive.id,
      }),
      400,
    );

    // Pagination and sorting still apply with a nested filter.
    const second = await makeProduct({ nested_subcategory_id: fx.jhumkas.id });
    const page = await productService.listPublicProducts({
      scope_category_id: fx.category.id,
      scope_subcategory_id: fx.earrings.id,
      scope_nested_subcategory_id: fx.jhumkas.id,
      sort: "price_asc",
      page: 1,
      limit: 1,
    });
    assert.equal(page.products.length, 1);
    assert.equal(page.pagination.total, 2);
    assert.equal(page.pagination.hasMore, true);
    assert.ok([fx.withNested.id, second.id].includes(page.products[0].id));

    // Facets can be scoped to a nested subcategory too.
    const facets = await productService.getPublicFilterOptions({
      category_id: fx.category.id,
      subcategory_id: fx.earrings.id,
      nested_subcategory_id: fx.jhumkas.id,
    });
    assert.equal(facets.totalProducts, 2);
  });

  test("public category payload nests only active nested subcategories", async () => {
    const category = await categoryService.getPublicCategoryBySlug(
      `nested-cat-${sfx}`,
    );
    const earrings = category.subcategories.find((item) => item.id === fx.earrings.id);
    const necklaces = category.subcategories.find((item) => item.id === fx.necklaces.id);
    assert.deepEqual(
      earrings.nested_subcategories.map((item) => item.name),
      ["Jhumka Earrings", "Stud Earrings"],
    );
    assert.deepEqual(
      necklaces.nested_subcategories.map((item) => item.name),
      ["Choker Sets"],
    );
    for (const nested of earrings.nested_subcategories) {
      assert.equal(nested.subcategory_id, fx.earrings.id);
    }
    const listed = await nestedService.listPublicNestedSubcategories({
      subcategory_id: fx.earrings.id,
    });
    assert.ok(listed.every((item) => item.name !== "Retired Style"));
  });

  test("deleting and re-parenting are blocked while products are assigned", async () => {
    await rejects(
      nestedService.deleteNestedSubcategory(fx.jhumkas.id),
      409,
      /Reassign those products first/,
    );
    await rejects(
      nestedService.updateNestedSubcategory(fx.jhumkas.id, {
        subcategory_id: fx.necklaces.id,
      }),
      409,
    );
    // The product is untouched.
    const product = await require("../../src/repositories/productRepository").getProductById(fx.withNested.id);
    assert.equal(product.nested_subcategory_id, fx.jhumkas.id);

    // An unused one can be deleted; deleting an unknown one is a 404.
    const spare = await nestedService.createNestedSubcategory({
      subcategory_id: fx.earrings.id,
      name: "Spare",
    });
    await nestedService.deleteNestedSubcategory(spare.id);
    await rejects(nestedService.getNestedSubcategory(spare.id), 404);
    await rejects(nestedService.deleteNestedSubcategory(spare.id), 404);
  });
}
