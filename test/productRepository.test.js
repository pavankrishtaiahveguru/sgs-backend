const { test } = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../src/config/database");
const productRepository = require("../src/repositories/productRepository");

const productId = "43191e3c-2911-4725-88ed-e3db64be37d6";
const variantId = "10000000-0000-4000-8000-000000000001";
const removedVariantId = "10000000-0000-4000-8000-000000000002";
const newVariantId = "10000000-0000-4000-8000-000000000003";

function installClient(t, hasOrders = false, hasReviews = false) {
  const originalConnect = pool.connect;
  const statements = [];
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      const statement = sql.replace(/\s+/g, " ").trim();
      statements.push(statement);
      if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") {
        return { rows: [] };
      }
      if (statement.startsWith("SELECT id FROM products")) {
        return { rows: [{ id: productId }] };
      }
      if (statement.startsWith("SELECT EXISTS")) {
        return { rows: [{ has_orders: hasOrders, has_reviews: hasReviews }] };
      }
      if (statement.startsWith("SELECT image_url")) {
        return {
          rows: [
            { image_url: "/uploads/products/product.png" },
            { image_url: "/uploads/products/shared.png" },
          ],
        };
      }
      if (statement.startsWith("DELETE FROM inventory")) {
        return { rows: [], rowCount: 1 };
      }
      if (statement.startsWith("DELETE FROM products")) {
        return { rows: [{ id: productId }], rowCount: 1 };
      }
      if (statement.startsWith("SELECT DISTINCT candidates.image_url")) {
        return {
          rows: params[0]
            .filter((imageUrl) => !imageUrl.endsWith("/shared.png"))
            .map((image_url) => ({ image_url })),
        };
      }
      throw new Error(`Unexpected repository query: ${statement}`);
    },
    release() {},
  });
  t.after(() => {
    pool.connect = originalConnect;
  });
  return statements;
}

function installProductUpdateClient(t, { failVariantInsert = false, reserved = 0 } = {}) {
  const originalConnect = pool.connect;
  const originalQuery = pool.query;
  const statements = [];
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      const statement = sql.replace(/\s+/g, " ").trim();
      statements.push(statement);
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) {
        return { rows: [] };
      }
      if (statement.startsWith("SELECT id FROM products")) {
        return { rows: [{ id: productId }] };
      }
      if (statement.startsWith("UPDATE products")) {
        return { rows: [], rowCount: 1 };
      }
      if (statement.startsWith("SELECT id, stock, original_price, weight, weight_unit, package_length_cm, package_width_cm, package_height_cm FROM product_variants")) {
        return {
          rows: [
            { id: variantId, stock: 25, original_price: null },
            { id: removedVariantId, stock: 5, original_price: null },
          ],
        };
      }
      if (statement.startsWith("SELECT sku FROM products")) {
        return { rows: [] };
      }
      if (statement.startsWith("SELECT COALESCE(SUM(quantity)")) {
        return { rows: [{ reserved_quantity: reserved }] };
      }
      if (statement.startsWith("INSERT INTO product_variants")) {
        if (failVariantInsert) throw new Error("Simulated variant insertion failure.");
        return { rows: [{ id: newVariantId }] };
      }
      if (statement.startsWith("UPDATE product_variants")) {
        return { rows: [], rowCount: 1 };
      }
      if (
        statement.startsWith("INSERT INTO inventory") ||
        statement.startsWith("INSERT INTO inventory_transactions")
      ) {
        return { rows: [] };
      }
      throw new Error(`Unexpected repository query: ${statement} (${params.length})`);
    },
    release() {},
  });
  pool.query = async () => ({ rows: [] });
  t.after(() => {
    pool.connect = originalConnect;
    pool.query = originalQuery;
  });
  return statements;
}

test("creates products using the current catalog schema", async (t) => {
  const originalConnect = pool.connect;
  const originalQuery = pool.query;
  const statements = [];
  let insertedProductParams;
  const now = new Date();
  const product = {
    id: productId,
    name: "Schema-compatible product",
    slug: "schema-compatible-product",
    sku: "SCP01",
    category_id: "20000000-0000-4000-8000-000000000001",
    subcategory_id: null,
    price: "199.00",
    original_price: null,
    weight: "750",
    weight_unit: "g",
    rapido_local_delivery_price: "2.50",
    discount: "0.00",
    rating: "0.0",
    featured: false,
    popular: false,
    bestseller: false,
    is_new: false,
    sale: false,
    active: true,
    stock: 5,
    badges: [],
    display_order: 0,
    created_at: now,
    updated_at: now,
    category_name: "General Store",
    category_slug: "general-store",
  };
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      const statement = sql.replace(/\s+/g, " ").trim();
      statements.push(statement);
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) {
        return { rows: [] };
      }
      if (statement.startsWith("INSERT INTO products")) {
        insertedProductParams = params;
        return { rows: [{ id: productId }] };
      }
      throw new Error(`Unexpected repository query: ${statement}`);
    },
    release() {},
  });
  pool.query = async (sql) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push(statement);
    if (statement.startsWith("SELECT p.id,")) return { rows: [product] };
    if (statement.startsWith("SELECT id, product_id, image_url")) {
      return { rows: [] };
    }
    if (statement.startsWith("SELECT v.id, v.product_id")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected repository query: ${statement}`);
  };
  t.after(() => {
    pool.connect = originalConnect;
    pool.query = originalQuery;
  });

  const created = await productRepository.createProductWithChildren(
    {
      name: product.name,
      slug: product.slug,
      sku: product.sku,
      category_id: product.category_id,
      subcategory_id: null,
      price: 199,
      original_price: null,
      weight: 750,
      weight_unit: "g",
      rapido_local_delivery_price: 2.5,
      discount: 0,
      featured: false,
      popular: false,
      bestseller: false,
      is_new: false,
      sale: false,
      active: true,
      stock: 5,
      badges: [],
    },
    [],
    [],
  );
  const insert = statements.find((statement) =>
    statement.startsWith("INSERT INTO products"),
  );
  const columns = insert
    .match(/INSERT INTO products \((.*?)\) VALUES/)[1]
    .split(",")
    .map((column) => column.trim());

  assert.equal(created.name, product.name);
  assert.equal(created.weight, 750);
  assert.equal(created.weight_unit, "g");
  assert.equal(insertedProductParams.length, 25);
  assert.equal(insertedProductParams[20], 2.5);
  assert.equal(insertedProductParams[6], null);
  assert.deepEqual(columns, [
    "name",
    "slug",
    "sku",
    "description",
    "short_description",
    "category_id",
    "subcategory_id",
    "nested_subcategory_id",
    "price",
    "original_price",
    "discount",
    "featured",
    "popular",
    "bestseller",
    "is_new",
    "sale",
    "active",
    "stock",
    "weight",
    "weight_unit",
    "rapido_local_delivery_price",
    "badges",
    "package_length_cm",
    "package_width_cm",
    "package_height_cm",
  ]);
});

test("updates product weight using parameterized columns", async (t) => {
  const originalConnect = pool.connect;
  const originalQuery = pool.query;
  let update;
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      const statement = sql.replace(/\s+/g, " ").trim();
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) {
        return { rows: [] };
      }
      if (statement.startsWith("SELECT id FROM products")) {
        return { rows: [{ id: productId }] };
      }
      if (statement.startsWith("UPDATE products")) {
        update = { statement, params };
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected product weight update query: ${statement}`);
    },
    release() {},
  });
  pool.query = async () => ({ rows: [] });
  t.after(() => {
    pool.connect = originalConnect;
    pool.query = originalQuery;
  });

  await productRepository.updateProduct(productId, {
    weight: 1.5,
    weight_unit: "kg",
  });

  assert.match(update.statement, /weight = \$1, weight_unit = \$2/);
  assert.deepEqual(update.params, [1.5, "kg", productId]);
});

test("updates Rapido price using a parameterized product column", async (t) => {
  const originalConnect = pool.connect;
  const originalQuery = pool.query;
  let update;
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      const statement = sql.replace(/\s+/g, " ").trim();
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) {
        return { rows: [] };
      }
      if (statement.startsWith("SELECT id FROM products")) {
        return { rows: [{ id: productId }] };
      }
      if (statement.startsWith("UPDATE products")) {
        update = { statement, params };
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected Rapido price update query: ${statement}`);
    },
    release() {},
  });
  pool.query = async () => ({ rows: [] });
  t.after(() => {
    pool.connect = originalConnect;
    pool.query = originalQuery;
  });

  await productRepository.updateProduct(productId, {
    rapido_local_delivery_price: 4.25,
  });

  assert.match(update.statement, /rapido_local_delivery_price = \$1/);
  assert.deepEqual(update.params, [4.25, productId]);
});

test("product deletion keeps shared image files and removes current inventory transactionally", async (t) => {
  const statements = installClient(t);

  const result = await productRepository.deleteProductIfUnused(productId);

  assert.deepEqual(result, {
    status: "deleted",
    images: ["/uploads/products/product.png"],
  });
  assert.ok(statements.includes("DELETE FROM inventory i USING product_variants v WHERE i.variant_id = v.id AND v.product_id = $1"));
  assert.equal(statements.at(-1), "COMMIT");
});

test("product edits save product, variants, stock movements and removals in one transaction", async (t) => {
  const statements = installProductUpdateClient(t);

  await productRepository.updateProduct(
    productId,
    { name: "Updated product", stock: 0 },
    [
      {
        id: variantId,
        variant_name: "Color",
        size: "Gold",
        sku: "GOLD-001",
        price: 199,
        stock: 30,
        active: true,
        display_order: 0,
      },
      {
        variant_name: "Size",
        size: "2-4",
        sku: null,
        price: 199,
        stock: 10,
        active: true,
        display_order: 1,
      },
    ],
  );

  assert.equal(statements[0], "BEGIN");
  assert.ok(statements.some((statement) => statement.startsWith("UPDATE products")));
  assert.ok(statements.some((statement) => statement.startsWith("INSERT INTO product_variants")));
  assert.ok(statements.some((statement) => statement.startsWith("INSERT INTO inventory")));
  assert.ok(statements.some((statement) => statement.startsWith("INSERT INTO inventory_transactions")));
  assert.ok(statements.some((statement) => statement.startsWith("UPDATE product_variants SET active = FALSE")));
  assert.equal(statements.at(-1), "COMMIT");
  assert.equal(statements.includes("ROLLBACK"), false);
});

test("product and variant edits roll back together when inserting a variant fails", async (t) => {
  const statements = installProductUpdateClient(t, { failVariantInsert: true });

  await assert.rejects(
    productRepository.updateProduct(
      productId,
      { name: "Updated product", stock: 0 },
      [
        {
          id: variantId,
          variant_name: "Color",
          size: "Gold",
          sku: "GOLD-001",
          price: 199,
          stock: 30,
          active: true,
          display_order: 0,
        },
        {
          variant_name: "Size",
          size: "2-4",
          sku: null,
          price: 199,
          stock: 10,
          active: true,
          display_order: 1,
        },
      ],
    ),
    /Simulated variant insertion failure/,
  );

  assert.ok(statements.some((statement) => statement.startsWith("UPDATE products")));
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.includes("COMMIT"), false);
});

test("resaving existing variant IDs updates them without inserting duplicates", async (t) => {
  const statements = installProductUpdateClient(t);

  await productRepository.updateProduct(productId, {}, [
    {
      id: variantId,
      variant_name: "Color",
      size: "Gold",
      sku: "GOLD-001",
      price: 199,
      stock: 25,
      active: true,
      display_order: 0,
    },
    {
      id: removedVariantId,
      variant_name: "Size",
      size: "2-4",
      sku: null,
      price: 199,
      stock: 5,
      active: true,
      display_order: 1,
    },
  ]);

  assert.equal(
    statements.filter((statement) => statement.startsWith("INSERT INTO product_variants")).length,
    0,
  );
  assert.equal(
    statements.filter((statement) => statement.startsWith("UPDATE product_variants SET variant_name")).length,
    2,
  );
  assert.equal(statements.at(-1), "COMMIT");
});

test("variant stock cannot be reduced below pending reservations", async (t) => {
  const statements = installProductUpdateClient(t, { reserved: 20 });

  await assert.rejects(
    productRepository.updateProduct(
      productId,
      { name: "Updated product", stock: 0 },
      [
        {
          id: variantId,
          variant_name: "Color",
          size: "Gold",
          sku: "GOLD-001",
          price: 199,
          stock: 10,
          active: true,
          display_order: 0,
        },
      ],
    ),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.errors[0].field, "variants.0.stock");
      return true;
    },
  );

  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.includes("COMMIT"), false);
});

test("product deletion rolls back and reports existing orders", async (t) => {
  const statements = installClient(t, true, false);

  const result = await productRepository.deleteProductIfUnused(productId);

  assert.deepEqual(result, {
    status: "blocked",
    hasOrders: true,
    hasReviews: false,
  });
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.some((statement) => statement.startsWith("DELETE FROM products")), false);
});

test("product deletion rolls back and reports existing reviews", async (t) => {
  const statements = installClient(t, false, true);

  const result = await productRepository.deleteProductIfUnused(productId);

  assert.deepEqual(result, {
    status: "blocked",
    hasOrders: false,
    hasReviews: true,
  });
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.some((statement) => statement.startsWith("DELETE FROM products")), false);
});

test("public product lookup filters inactive products and variants", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  const now = new Date();
  pool.query = async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push({ statement, params });
    if (statement.startsWith("SELECT p.id FROM products p")) {
      return { rows: [{ id: productId }] };
    }
    if (statement.startsWith("SELECT p.id, p.name, p.slug")) {
      return {
        rows: [{
          id: productId,
          name: "Public test product",
          slug: "public-test-product",
          sku: "PUB01",
          category_id: "20000000-0000-4000-8000-000000000001",
          subcategory_id: null,
          price: "199.00",
          original_price: "249.00",
          weight: null,
          weight_unit: null,
          discount: "20.00",
          rating: "0.0",
          featured: false,
          popular: false,
          bestseller: false,
          is_new: false,
          sale: true,
          active: true,
          stock: 0,
          badges: [],
          display_order: 0,
          created_at: now,
          updated_at: now,
          category_name: "General Store",
          category_slug: "general-store",
          subcategory_name: null,
          subcategory_slug: null,
        }],
      };
    }
    if (statement.startsWith("SELECT id, product_id, image_url")) {
      return { rows: [] };
    }
    if (statement.startsWith("SELECT v.id, v.product_id")) {
      assert.equal(params[2], false);
      return {
        rows: [{
          id: variantId,
          product_id: productId,
          variant_name: "Color",
          size: "Gold",
          sku: "PUB01-GOLD",
          price: "199.00",
          original_price: "249.00",
          stock: 5,
          active: true,
          display_order: 0,
          created_at: now,
          updated_at: now,
          low_stock_threshold: 5,
        }],
      };
    }
    throw new Error(`Unexpected public product query: ${statement}`);
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  const product = await productRepository.getPublicProductBySlug("public-test-product");

  assert.equal(product.id, productId);
  assert.equal(product.sku, "PUB01");
  assert.equal(product.weight, null);
  assert.equal(product.weight_unit, null);
  assert.equal(product.available_stock, 5);
  assert.equal(product.low_stock_threshold, 5);
  assert.equal(product.variants[0].available_stock, 5);
  assert.equal(product.variants[0].low_stock_threshold, 5);
  assert.match(
    statements.find(({ statement }) =>
      statement.startsWith("SELECT p.id, p.name, p.slug"),
    ).statement,
    /p\.sku/,
  );
  assert.match(
    statements.find(({ statement }) =>
      statement.startsWith("SELECT p.id, p.name, p.slug"),
    ).statement,
    /p\.weight, p\.weight_unit/,
  );
  assert.deepEqual(product.variants.map((variant) => variant.id), [variantId]);
  const productQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT p.id FROM products p"),
  );
  assert.match(productQuery.statement, /p\.active = TRUE AND c\.active = TRUE/);
  const variantQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT v.id, v.product_id"),
  );
  assert.match(variantQuery.statement, /AND \(\$3::BOOLEAN OR v\.active = TRUE\)/);
  assert.match(variantQuery.statement, /COALESCE\(i\.low_stock_threshold, 5\)/);
  assert.match(variantQuery.statement, /GREATEST\(\s*v\.stock - COALESCE\(/);
});

test("public product pages apply filters, stable sorting, limits, and filtered totals", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push({ statement, params });
    if (statement.startsWith("SELECT COUNT(*)")) {
      return { rows: [{ total: 45 }] };
    }
    if (statement.startsWith("SELECT p.id,")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected public product list query: ${statement}`);
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  const result = await productRepository.getAllProducts({
    includeInactive: false,
    categoryId: "20000000-0000-4000-8000-000000000001",
    subcategoryId: "10000000-0000-4000-8000-000000000001",
    search: "bangles",
    available: true,
    sort: "price_asc",
    page: 2,
    limit: 20,
  });

  assert.deepEqual(result, { products: [], total: 45 });
  const productQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT p.id,"),
  );
  const countQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT COUNT(*)"),
  );
  assert.match(productQuery.statement, /p\.active = TRUE AND c\.active = TRUE/);
  assert.match(productQuery.statement, /p\.sku/);
  assert.match(productQuery.statement, /p\.weight, p\.weight_unit/);
  assert.match(productQuery.statement, /COALESCE\(i\.low_stock_threshold, 5\)/);
  assert.match(productQuery.statement, /GREATEST\(\s*pv\.stock - COALESCE\(/);
  assert.match(productQuery.statement, /p\.category_id = ANY\(\$1::UUID\[\]\)/);
  assert.match(productQuery.statement, /p\.subcategory_id = ANY\(\$2::UUID\[\]\)/);
  assert.match(productQuery.statement, /STRPOS\(LOWER\(p\.name\), LOWER\(\$3::TEXT\)\)/);
  assert.match(productQuery.statement, /available_variant\.active = TRUE/);
  assert.match(
    productQuery.statement,
    /ORDER BY p\.price ASC NULLS LAST, p\.id ASC LIMIT \$5 OFFSET \$6/,
  );
  assert.deepEqual(productQuery.params, [
    ["20000000-0000-4000-8000-000000000001"],
    ["10000000-0000-4000-8000-000000000001"],
    "bangles",
    true,
    20,
    20,
  ]);
  assert.match(countQuery.statement, /p\.category_id = ANY\(\$1::UUID\[\]\)/);
  assert.match(countQuery.statement, /\) = \$4::BOOLEAN/);
  assert.deepEqual(countQuery.params, productQuery.params.slice(0, 4));
});

test("public related products prioritize subcategory and category with storefront visibility", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push({ statement, params });
    if (statement.startsWith("SELECT COUNT(*)")) {
      return { rows: [{ total: 6 }] };
    }
    if (statement.startsWith("SELECT p.id,")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected related product query: ${statement}`);
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  await productRepository.getAllProducts({
    includeInactive: false,
    relatedProductId: productId,
    page: 1,
    limit: 4,
  });

  const productQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT p.id,"),
  );
  const countQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT COUNT(*)"),
  );
  assert.match(productQuery.statement, /p\.active = TRUE AND c\.active = TRUE/);
  assert.match(
    productQuery.statement,
    /JOIN products related_target ON related_target\.id = \$1::UUID/,
  );
  assert.match(productQuery.statement, /p\.id <> \$1::UUID/);
  assert.match(
    productQuery.statement,
    /WHEN related_target\.subcategory_id IS NOT NULL AND p\.subcategory_id = related_target\.subcategory_id THEN 0 WHEN p\.category_id = related_target\.category_id THEN 1 ELSE 2 END ASC/,
  );
  assert.match(productQuery.statement, /LIMIT \$2 OFFSET \$3$/);
  assert.deepEqual(productQuery.params, [productId, 4, 0]);
  assert.match(countQuery.statement, /JOIN products related_target/);
  assert.deepEqual(countQuery.params, [productId]);
});

test("public product sorting supports best-selling and highest-rated products", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push(statement);
    if (statement.startsWith("SELECT COUNT(*)")) {
      return { rows: [{ total: 0 }] };
    }
    if (statement.startsWith("SELECT p.id,")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected public product list query: ${statement}`);
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  await productRepository.getAllProducts({
    includeInactive: false,
    sort: "best_selling",
    page: 1,
    limit: 20,
  });
  await productRepository.getAllProducts({
    includeInactive: false,
    sort: "highest_rated",
    page: 1,
    limit: 20,
  });

  assert.match(
    statements[0],
    /ORDER BY COALESCE\(\([\s\S]*SUM\(sold_items\.quantity\)[\s\S]*sold_orders\.payment_status = 'PAID'[\s\S]*p\.display_order ASC, p\.created_at DESC, p\.id ASC/,
  );
  assert.match(
    statements[2],
    /ORDER BY p\.rating DESC NULLS LAST, p\.display_order ASC, p\.created_at DESC, p\.id ASC/,
  );
});

test("public product sorting supports all shop options with stable ordering", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push(statement);
    if (statement.startsWith("SELECT COUNT(*)")) {
      return { rows: [{ total: 0 }] };
    }
    if (statement.startsWith("SELECT p.id,")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected public product list query: ${statement}`);
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  const sortOrders = [
    ["featured", "p.featured = TRUE OR p.badges ? 'FEATURED'"],
    ["popular", "p.popular = TRUE OR p.badges ? 'POPULAR'"],
    ["bestseller", "p.bestseller = TRUE OR p.badges ? 'BESTSELLER'"],
    ["new", "p.is_new = TRUE OR p.badges ? 'NEW'"],
    ["name_asc", "LOWER(p.name) ASC NULLS LAST"],
    ["name_desc", "LOWER(p.name) DESC NULLS LAST"],
    ["price_asc", "p.price ASC NULLS LAST"],
    ["price_desc", "p.price DESC NULLS LAST"],
    ["date_asc", "p.created_at ASC NULLS LAST"],
    ["date_desc", "p.created_at DESC NULLS LAST"],
  ];

  for (const [sort] of sortOrders) {
    await productRepository.getAllProducts({
      includeInactive: false,
      sort,
      page: 1,
      limit: 20,
    });
  }

  const productQueries = statements.filter((statement) =>
    statement.startsWith("SELECT p.id,"),
  );
  assert.equal(productQueries.length, sortOrders.length);
  for (const [index, [, ordering]] of sortOrders.entries()) {
    assert.ok(
      productQueries[index].includes(ordering),
      `Expected ${sortOrders[index][0]} ordering to include "${ordering}".`,
    );
    assert.match(productQueries[index], /p\.id ASC LIMIT \$\d+ OFFSET \$\d+$/);
  }
});

test("public product filters keep route scope separate from customer selections", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push({ statement, params });
    if (statement.startsWith("SELECT COUNT(*)")) {
      return { rows: [{ total: 0 }] };
    }
    if (statement.startsWith("SELECT p.id,")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected scoped product query: ${statement}`);
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  await productRepository.getAllProducts({
    includeInactive: false,
    scopeCategoryId: "20000000-0000-4000-8000-000000000001",
    categoryIds: ["20000000-0000-4000-8000-000000000002"],
    scopeSubcategoryId: "30000000-0000-4000-8000-000000000001",
    subcategoryIds: ["30000000-0000-4000-8000-000000000002"],
    page: 1,
    limit: 20,
  });

  const productQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT p.id,"),
  );
  assert.match(productQuery.statement, /p\.category_id = \$\d+::UUID/);
  assert.match(productQuery.statement, /p\.category_id = ANY\(\$\d+::UUID\[\]\)/);
  assert.match(productQuery.statement, /p\.subcategory_id = \$\d+::UUID/);
  assert.match(productQuery.statement, /p\.subcategory_id = ANY\(\$\d+::UUID\[\]\)/);
  assert.deepEqual(productQuery.params.slice(0, 4), [
    "20000000-0000-4000-8000-000000000001",
    ["20000000-0000-4000-8000-000000000002"],
    "30000000-0000-4000-8000-000000000001",
    ["30000000-0000-4000-8000-000000000002"],
  ]);
});

test("public filter facets apply parameterized category and subcategory scope", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push({ statement, params });
    if (statement.startsWith("SELECT MIN(p.price)")) {
      return { rows: [{ min_price: null, max_price: null, total: 0 }] };
    }
    return { rows: [] };
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  const facets = await productRepository.getProductFilterFacets({
    categoryId: "20000000-0000-4000-8000-000000000001",
    subcategoryId: "30000000-0000-4000-8000-000000000001",
  });

  // price, categories, subcategories, nested subcategories, availability, badges
  assert.equal(statements.length, 6);
  assert.ok(statements.some(({ statement }) => /JOIN nested_subcategories ns/.test(statement)));
  for (const { statement, params } of statements) {
    assert.match(statement, /p\.category_id = \$1::UUID/);
    assert.match(statement, /p\.subcategory_id = \$2::UUID/);
    assert.deepEqual(params, [
      "20000000-0000-4000-8000-000000000001",
      "30000000-0000-4000-8000-000000000001",
    ]);
  }
  assert.deepEqual(facets.priceRange, { min: 0, max: 0 });
  assert.equal(facets.totalProducts, 0);
});

test("public product search matches name and SKU case-insensitively with bound parameters", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push({ statement, params });
    if (statement.startsWith("SELECT COUNT(*)")) return { rows: [{ total: 0 }] };
    return { rows: [] };
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  const hostile = "JH001'; DROP TABLE products; --";
  await productRepository.getAllProducts({
    includeInactive: false,
    search: hostile,
    page: 1,
    limit: 8,
  });

  const productQuery = statements.find(({ statement }) =>
    statement.startsWith("SELECT p.id,"),
  );
  // Partial, case-insensitive match on both name and SKU.
  assert.match(productQuery.statement, /STRPOS\(LOWER\(p\.name\), LOWER\(\$1::TEXT\)\) > 0/);
  assert.match(productQuery.statement, /STRPOS\(LOWER\(COALESCE\(p\.sku, ''\)\), LOWER\(\$1::TEXT\)\) > 0/);
  // Only active, publicly visible products.
  assert.match(productQuery.statement, /p\.active = TRUE AND c\.active = TRUE AND \(p\.subcategory_id IS NULL OR s\.active = TRUE\)/);
  // Result limit is bound, and user input is never interpolated into SQL.
  assert.match(productQuery.statement, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(productQuery.params, [hostile, 8, 0]);
  assert.ok(!productQuery.statement.includes("DROP TABLE"));
});

test("public product search also matches subcategory names without duplicating products", async (t) => {
  const originalQuery = pool.query;
  const statements = [];
  pool.query = async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, " ").trim();
    statements.push({ statement, params });
    if (statement.startsWith("SELECT COUNT(*)")) return { rows: [{ total: 0 }] };
    return { rows: [] };
  };
  t.after(() => {
    pool.query = originalQuery;
  });

  await productRepository.getAllProducts({
    includeInactive: false,
    search: "Jhumka",
    page: 1,
    limit: 8,
  });

  for (const { statement, params } of statements) {
    // Case-insensitive partial match on the subcategory, bound as one parameter
    // shared with the name and SKU conditions (any of them may match).
    assert.match(statement, /STRPOS\(LOWER\(COALESCE\(s\.name, ''\)\), LOWER\(\$1::TEXT\)\) > 0/);
    assert.match(statement, /STRPOS\(LOWER\(p\.name\), LOWER\(\$1::TEXT\)\) > 0 OR/);
    assert.match(statement, /STRPOS\(LOWER\(COALESCE\(p\.sku, ''\)\), LOWER\(\$1::TEXT\)\) > 0/);
    assert.equal(params[0], "Jhumka");
    // Products have one subcategory (products.subcategory_id -> subcategories.id),
    // so a plain LEFT JOIN yields one row per product: no DISTINCT/GROUP BY needed.
    assert.match(statement, /LEFT JOIN subcategories s ON s\.id = p\.subcategory_id/);
    assert.doesNotMatch(statement, /JOIN product_subcategories|UNNEST/i);
    // Inactive products and inactive subcategories stay hidden.
    assert.match(statement, /p\.active = TRUE AND c\.active = TRUE AND \(p\.subcategory_id IS NULL OR s\.active = TRUE\)/);
  }
});
