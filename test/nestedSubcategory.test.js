const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const jwt = require("jsonwebtoken");
const { env } = require("../src/config/env");
const adminRepository = require("../src/repositories/adminRepository");
const nestedRepository = require("../src/repositories/nestedSubcategoryRepository");
const productRepository = require("../src/repositories/productRepository");
const storageService = require("../src/services/storageService");
const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-nested-uploads-"));
env.uploadDir = uploadRoot;
const nestedService = require("../src/services/nestedSubcategoryService");
const productService = require("../src/services/productService");
const {
  createNestedSubcategorySchema,
  updateNestedSubcategorySchema,
  publicNestedSubcategoryQuerySchema,
  reorderNestedSubcategoriesSchema,
} = require("../src/validators/nestedSubcategoryValidators");
const {
  publicProductListQuerySchema,
  createProductSchema,
  productFilterScopeQuerySchema,
} = require("../src/validators/productValidators");
const app = require("../src/app");

if (!env.jwtSecret) env.jwtSecret = "unit-test-only-jwt-secret-not-for-production";

const ID = {
  category: "62ea2b1f-e2de-428c-88bd-50d7de3cf16a",
  sub: "10000000-0000-4000-8000-000000000001",
  otherSub: "10000000-0000-4000-8000-000000000002",
  nested: "20000000-0000-4000-8000-000000000001",
};

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await fs.promises.rm(uploadRoot, { recursive: true, force: true });
});

function patch(t, target, replacements) {
  const originals = {};
  for (const [name, value] of Object.entries(replacements)) {
    originals[name] = target[name];
    target[name] = value;
  }
  t.after(() => Object.assign(target, originals));
}

const rejectsWith = (promise, status, pattern) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.statusCode, status, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });

// ---------------------------------------------------------------- validators

test("nested subcategory create schema validates and defaults fields", () => {
  const parsed = createNestedSubcategorySchema.parse({
    subcategory_id: ID.sub,
    name: "  Jhumkas ",
  });
  assert.equal(parsed.name, "Jhumkas");
  assert.equal(parsed.active, true);
  assert.equal(parsed.display_order, 0);
  assert.equal(parsed.slug, "");

  const fromForm = createNestedSubcategorySchema.parse({
    subcategory_id: ID.sub,
    name: "Hoops",
    active: "false",
    display_order: "4",
  });
  assert.equal(fromForm.active, false);
  assert.equal(fromForm.display_order, 4);

  assert.equal(
    createNestedSubcategorySchema.safeParse({ subcategory_id: "nope", name: "Ab" })
      .success,
    false,
  );
  assert.equal(
    createNestedSubcategorySchema.safeParse({ subcategory_id: ID.sub, name: "A" })
      .success,
    false,
  );
  assert.equal(
    createNestedSubcategorySchema.safeParse({ name: "Jhumkas" }).success,
    false,
  );
});

test("nested subcategory update, public query and reorder schemas", () => {
  assert.equal(updateNestedSubcategorySchema.safeParse({}).success, false);
  assert.equal(updateNestedSubcategorySchema.safeParse({ active: "true" }).success, true);
  assert.equal(publicNestedSubcategoryQuerySchema.safeParse({}).success, false);
  assert.equal(
    publicNestedSubcategoryQuerySchema.safeParse({ subcategory_id: ID.sub }).success,
    true,
  );
  assert.equal(
    publicNestedSubcategoryQuerySchema.safeParse({ subcategory_id: "x" }).success,
    false,
  );
  assert.equal(
    reorderNestedSubcategoriesSchema.safeParse({
      items: [
        { id: ID.nested, display_order: 1 },
        { id: ID.nested, display_order: 2 },
      ],
    }).success,
    false,
  );
});

test("product list query accepts nested filters only with category and subcategory", () => {
  const base = { scope_category_id: ID.category, scope_subcategory_id: ID.sub };
  assert.equal(
    publicProductListQuerySchema.safeParse({
      ...base,
      scope_nested_subcategory_id: ID.nested,
    }).success,
    true,
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({
      scope_category_id: ID.category,
      scope_nested_subcategory_id: ID.nested,
    }).success,
    false,
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({ scope_nested_subcategory_id: ID.nested })
      .success,
    false,
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({
      ...base,
      scope_nested_subcategory_id: "not-a-uuid",
    }).success,
    false,
  );
  // Existing queries are unaffected.
  assert.equal(publicProductListQuerySchema.safeParse({}).success, true);
  assert.equal(
    publicProductListQuerySchema.safeParse(base).success,
    true,
  );
  assert.equal(
    productFilterScopeQuerySchema.safeParse({
      category_id: ID.category,
      nested_subcategory_id: ID.nested,
    }).success,
    false,
  );
});

test("product create schema treats the nested subcategory as optional", () => {
  const shape = createProductSchema.shape;
  assert.equal(shape.nested_subcategory_id.safeParse(undefined).success, true);
  assert.equal(shape.nested_subcategory_id.safeParse(null).success, true);
  assert.equal(shape.nested_subcategory_id.safeParse(ID.nested).success, true);
  assert.equal(shape.nested_subcategory_id.safeParse("bad").success, false);
});

// ------------------------------------------------------------------- service

test("create rejects unknown parent subcategory and duplicates", async (t) => {
  patch(t, nestedRepository, {
    getSubcategoryParent: async () => null,
    findDuplicateName: async () => null,
    findDuplicateSlug: async () => null,
  });
  await rejectsWith(
    nestedService.createNestedSubcategory({ subcategory_id: ID.sub, name: "Jhumkas" }),
    404,
    /Subcategory not found/,
  );

  nestedRepository.getSubcategoryParent = async () => ({
    id: ID.sub,
    category_id: ID.category,
  });
  nestedRepository.findDuplicateSlug = async () => ({ id: ID.nested });
  await rejectsWith(
    nestedService.createNestedSubcategory({ subcategory_id: ID.sub, name: "Jhumkas" }),
    409,
  );
});

test("create generates a slug and stores the image through the storage service", async (t) => {
  let stored;
  let uploaded;
  patch(t, nestedRepository, {
    getSubcategoryParent: async () => ({ id: ID.sub, category_id: ID.category }),
    findDuplicateName: async () => null,
    findDuplicateSlug: async () => null,
    createNestedSubcategory: async (fields) => {
      stored = fields;
      return fields;
    },
  });
  patch(t, storageService, {
    uploadNestedSubcategoryImage: async ({ nestedSubcategoryId }) => {
      uploaded = nestedSubcategoryId;
      return `/uploads/nested-subcategories/${nestedSubcategoryId}/x.png`;
    },
  });
  const created = await nestedService.createNestedSubcategory(
    { subcategory_id: ID.sub, name: "Kundan Earrings", slug: "", active: true },
    { originalname: "x.png" },
  );
  assert.equal(created.slug, "kundan-earrings");
  assert.equal(stored.subcategory_id, ID.sub);
  assert.equal(created.image, `/uploads/nested-subcategories/${uploaded}/x.png`);
});

test("delete is refused while products are assigned and leaves the image alone", async (t) => {
  let imageDeleted = false;
  patch(t, nestedRepository, {
    getNestedSubcategoryById: async () => ({
      id: ID.nested,
      image: `/uploads/nested-subcategories/${ID.nested}/a.png`,
    }),
    deleteNestedSubcategoryIfUnused: async () => null,
    countProductsForNestedSubcategory: async () => 3,
  });
  patch(t, storageService, {
    deleteNestedSubcategoryImage: async () => {
      imageDeleted = true;
    },
  });
  await rejectsWith(
    nestedService.deleteNestedSubcategory(ID.nested),
    409,
    /3 products are assigned.*Reassign/,
  );
  assert.equal(imageDeleted, false);

  nestedRepository.deleteNestedSubcategoryIfUnused = async () => ({ id: ID.nested });
  await nestedService.deleteNestedSubcategory(ID.nested);
  assert.equal(imageDeleted, true);
});

test("moving a nested subcategory with products to another subcategory is refused", async (t) => {
  patch(t, nestedRepository, {
    getNestedSubcategoryById: async () => ({
      id: ID.nested,
      subcategory_id: ID.sub,
      name: "Jhumkas",
      slug: "jhumkas",
      image: null,
    }),
    getSubcategoryParent: async () => ({ id: ID.otherSub, category_id: ID.category }),
    countProductsForNestedSubcategory: async () => 1,
    findDuplicateName: async () => null,
    findDuplicateSlug: async () => null,
  });
  await rejectsWith(
    nestedService.updateNestedSubcategory(ID.nested, { subcategory_id: ID.otherSub }),
    409,
    /Reassign/,
  );
});

test("update keeps the existing image unless replaced or removed", async (t) => {
  const existing = {
    id: ID.nested,
    subcategory_id: ID.sub,
    name: "Jhumkas",
    slug: "jhumkas",
    image: `/uploads/nested-subcategories/${ID.nested}/old.png`,
  };
  const removed = [];
  let saved;
  patch(t, nestedRepository, {
    getNestedSubcategoryById: async () => existing,
    getSubcategoryParent: async () => ({ id: ID.sub, category_id: ID.category }),
    findDuplicateName: async () => null,
    findDuplicateSlug: async () => null,
    updateNestedSubcategory: async (_id, fields) => {
      saved = fields;
      return { ...existing, ...fields };
    },
  });
  patch(t, storageService, {
    deleteNestedSubcategoryImage: async (image) => removed.push(image),
  });

  await nestedService.updateNestedSubcategory(ID.nested, { description: "New" });
  assert.equal(saved.image, existing.image);
  assert.deepEqual(removed, []);

  await nestedService.updateNestedSubcategory(ID.nested, { image: "" });
  assert.equal(saved.image, null);
  assert.deepEqual(removed, [existing.image]);
});

// ------------------------------------------------------ product service rules

function productFixture(overrides = {}) {
  return {
    name: "Test Jhumka",
    category_id: ID.category,
    subcategory_id: ID.sub,
    nested_subcategory_id: ID.nested,
    price: 100,
    original_price: null,
    weight: 10,
    weight_unit: "g",
    sku: "ABCDE",
    stock: 1,
    active: true,
    badges: [],
    images: [],
    variants: [],
    ...overrides,
  };
}

test("product creation validates the nested subcategory belongs to the subcategory", async (t) => {
  let created;
  patch(t, productRepository, {
    getCategory: async () => ({ id: ID.category }),
    getSubcategory: async () => ({ id: ID.sub }),
    getNestedSubcategory: async (_id, subcategoryId) =>
      subcategoryId === ID.sub ? { id: ID.nested } : null,
    getProductBySlug: async () => null,
    getProductSkuOwner: async () => null,
    getVariantSkuOwner: async () => null,
    createProductWithChildren: async (fields) => {
      created = fields;
      return fields;
    },
  });

  await productService.createProduct(productFixture());
  assert.equal(created.nested_subcategory_id, ID.nested);

  await productService.createProduct(productFixture({ nested_subcategory_id: null }));
  assert.equal(created.nested_subcategory_id, null);

  productRepository.getNestedSubcategory = async () => null;
  await rejectsWith(
    productService.createProduct(productFixture()),
    400,
    /does not belong to the selected subcategory/,
  );
  await rejectsWith(
    productService.createProduct(productFixture({ subcategory_id: null })),
    400,
    /subcategory is required/,
  );
});

test("moving a product to another subcategory clears its nested assignment", async (t) => {
  let updatedFields;
  const existing = {
    id: "30000000-0000-4000-8000-000000000001",
    name: "Test",
    slug: "test",
    sku: "ABCDE",
    category_id: ID.category,
    subcategory_id: ID.sub,
    nested_subcategory_id: ID.nested,
    price: 100,
    original_price: null,
    weight: 10,
    weight_unit: "g",
  };
  patch(t, productRepository, {
    getProductById: async () => existing,
    getCategory: async () => ({ id: ID.category }),
    getSubcategory: async () => ({ id: ID.otherSub }),
    getNestedSubcategory: async () => null,
    getProductSkuOwner: async () => null,
    getVariantSkuOwner: async () => null,
    updateProduct: async (_id, fields) => {
      updatedFields = fields;
      return { ...existing, ...fields };
    },
  });
  await productService.updateProduct(existing.id, { subcategory_id: ID.otherSub });
  assert.equal(updatedFields.subcategory_id, ID.otherSub);
  assert.equal(updatedFields.nested_subcategory_id, null);

  // An unrelated edit leaves the nested assignment alone.
  productRepository.getSubcategory = async () => ({ id: ID.sub });
  productRepository.getNestedSubcategory = async () => ({ id: ID.nested });
  await productService.updateProduct(existing.id, { short_description: "x" });
  assert.equal("nested_subcategory_id" in updatedFields, false);
});

test("storefront nested filter is validated against its subcategory and category", async (t) => {
  let received;
  patch(t, productRepository, {
    getActiveNestedSubcategoryInScope: async (nested, sub, category) =>
      nested === ID.nested && sub === ID.sub && category === ID.category
        ? { id: nested }
        : null,
    getAllProducts: async (options) => {
      received = options;
      return { products: [], total: 0 };
    },
  });

  await productService.listPublicProducts({
    scope_category_id: ID.category,
    scope_subcategory_id: ID.sub,
    scope_nested_subcategory_id: ID.nested,
  });
  assert.equal(received.scopeNestedSubcategoryId, ID.nested);
  assert.equal(received.scopeSubcategoryId, ID.sub);

  await rejectsWith(
    productService.listPublicProducts({
      scope_category_id: ID.category,
      scope_subcategory_id: ID.otherSub,
      scope_nested_subcategory_id: ID.nested,
    }),
    400,
  );

  // Category and subcategory filters keep working without a nested filter.
  received = null;
  await productService.listPublicProducts({
    scope_category_id: ID.category,
    scope_subcategory_id: ID.sub,
  });
  assert.equal(received.scopeNestedSubcategoryId, undefined);
});

// ------------------------------------------------------------- HTTP / access

test("admin nested subcategory endpoints require authentication", async () => {
  for (const [method, url] of [
    ["GET", "/api/admin/nested-subcategories"],
    ["GET", `/api/admin/nested-subcategories/${ID.nested}`],
    ["POST", "/api/admin/nested-subcategories"],
    ["PUT", `/api/admin/nested-subcategories/${ID.nested}`],
    ["PATCH", "/api/admin/nested-subcategories/reorder"],
    ["DELETE", `/api/admin/nested-subcategories/${ID.nested}`],
  ]) {
    const response = await fetch(`${baseUrl}${url}`, { method });
    assert.equal(response.status, 401, `${method} ${url}`);
  }
});

test("customer tokens cannot use the admin nested subcategory endpoints", async (t) => {
  const token = jwt.sign({ sub: "customer-id", type: "customer" }, env.jwtSecret);
  const response = await fetch(`${baseUrl}/api/admin/nested-subcategories`, {
    headers: { cookie: `sgs_admin_token=${token}` },
  });
  assert.ok([401, 403].includes(response.status));
  void t;
});

test("admins can list, validate and fetch nested subcategories", async (t) => {
  patch(t, adminRepository, {
    findById: async (id) => ({ id, status: "active" }),
  });
  let filters;
  patch(t, nestedRepository, {
    getAllNestedSubcategories: async (received) => {
      filters = received;
      return [{ id: ID.nested, name: "Jhumkas" }];
    },
    getNestedSubcategoryById: async () => null,
  });
  const token = jwt.sign(
    { sub: "admin-id", type: "admin", role: "admin" },
    env.jwtSecret,
  );
  const headers = { cookie: `sgs_admin_token=${token}` };

  const list = await fetch(
    `${baseUrl}/api/admin/nested-subcategories?subcategory_id=${ID.sub}`,
    { headers },
  );
  assert.equal(list.status, 200);
  assert.equal((await list.json()).data.nested_subcategories[0].name, "Jhumkas");
  assert.equal(filters.subcategoryId, ID.sub);

  const badFilter = await fetch(
    `${baseUrl}/api/admin/nested-subcategories?subcategory_id=oops`,
    { headers },
  );
  assert.equal(badFilter.status, 400);

  const missing = await fetch(
    `${baseUrl}/api/admin/nested-subcategories/${ID.nested}`,
    { headers },
  );
  assert.equal(missing.status, 404);

  const invalidBody = await fetch(`${baseUrl}/api/admin/nested-subcategories`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ name: "No parent" }),
  });
  assert.equal(invalidBody.status, 400);
});

test("public nested subcategory endpoint requires a parent and returns the active list", async (t) => {
  patch(t, nestedRepository, {
    getActiveNestedSubcategories: async () => [
      {
        id: ID.nested,
        subcategory_id: ID.sub,
        name: "Jhumkas",
        slug: "jhumkas",
        image: null,
        display_order: 1,
      },
    ],
  });
  const none = await fetch(`${baseUrl}/api/nested-subcategories`);
  assert.equal(none.status, 400);

  const ok = await fetch(`${baseUrl}/api/nested-subcategories?subcategory_id=${ID.sub}`);
  assert.equal(ok.status, 200);
  const [item] = (await ok.json()).data.nested_subcategories;
  assert.deepEqual(Object.keys(item).sort(), [
    "display_order",
    "id",
    "image",
    "name",
    "slug",
    "subcategory_id",
  ]);
});

test("deleting a subcategory that still has nested subcategories gives a specific 409", async (t) => {
  const subcategoryRepository = require("../src/repositories/subcategoryRepository");
  const subcategoryService = require("../src/services/subcategoryService");
  patch(t, subcategoryRepository, {
    getSubcategoryById: async () => ({ id: ID.sub, image: null }),
    deleteSubcategoryIfUnused: async () => {
      const error = new Error("fk");
      error.code = "23503";
      throw error;
    },
  });
  await rejectsWith(subcategoryService.deleteSubcategory(ID.sub), 409, /nested subcategories/);
});
