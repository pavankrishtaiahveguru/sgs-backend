const { test } = require("node:test");
const assert = require("node:assert/strict");
const normalizeSlug = require("../src/utils/slug");
const {
  createProductSchema,
  updateProductSchema,
  imageReorderSchema,
  variantSchema,
  publicProductListQuerySchema,
  productFilterScopeQuerySchema,
  relatedProductsQuerySchema,
  productSearchQuerySchema,
  skuAvailabilityQuerySchema,
} = require("../src/validators/productValidators");

const categoryId = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";
const subcategoryId = "10000000-0000-4000-8000-000000000001";

test("validates optional category and subcategory facet scope", () => {
  assert.deepEqual(productFilterScopeQuerySchema.parse({}), {});
  assert.deepEqual(
    productFilterScopeQuerySchema.parse({
      category_id: categoryId,
      subcategory_id: subcategoryId,
    }),
    {
      category_id: categoryId,
      subcategory_id: subcategoryId,
    },
  );
  assert.equal(
    productFilterScopeQuerySchema.safeParse({
      subcategory_id: subcategoryId,
    }).success,
    false,
  );
});

test("normalizes product slugs and parses JSON-compatible values", () => {
  assert.equal(normalizeSlug("  Café & Glass  Bangles "), "cafe-glass-bangles");

  const parsed = createProductSchema.parse({
    name: "Classic Glass Bangles",
    slug: "",
    sku: "gb001",
    category_id: categoryId,
    subcategory_id: subcategoryId,
    price: "299",
    original_price: "349",
    weight: "1.5",
    weight_unit: "kg",
    stock: "20",
    active: "true",
    badges: ["BESTSELLER"],
    images: [
      { image_url: "https://example.com/bangles.jpg", is_primary: true },
    ],
    variants: [
      {
        variant_name: "Size 6",
        size: "6",
        sku: "SGB-006",
        price: "299",
        stock: "20",
        active: "true",
      },
    ],
  });

  assert.equal(parsed.price, 299);
  assert.equal(parsed.sku, "GB001");
  assert.equal(parsed.original_price, 349);
  assert.equal(parsed.weight, 1.5);
  assert.equal(parsed.weight_unit, "kg");
  assert.equal(parsed.stock, 20);
  assert.equal(parsed.active, true);
  assert.deepEqual(parsed.badges, ["BESTSELLER"]);
  assert.equal(
    createProductSchema.safeParse({
      name: "Legacy Sale Badge",
      sku: "SALE1",
      category_id: categoryId,
      price: 100,
      badges: ["SALE"],
    }).success,
    false,
  );
  assert.equal(
    createProductSchema.safeParse({
      name: "Multiple Badges",
      sku: "BADGE",
      category_id: categoryId,
      price: 100,
      badges: ["FEATURED", "POPULAR"],
    }).success,
    false,
  );
});

test("passes product image arrays to service for image-limit enforcement", () => {
  const result = createProductSchema.safeParse({
    name: "Too Many Images",
    sku: "IMG01",
    category_id: categoryId,
    price: 100,
    weight: 250,
    weight_unit: "g",
    images: Array.from({ length: 6 }, (_, index) => ({
      image_url: `https://example.com/image-${index + 1}.jpg`,
    })),
  });
  assert.equal(result.success, true);
});

test("requires product SKUs to normalize to exactly five uppercase alphanumeric characters", () => {
  const validProduct = {
    name: "Classic Glass Bangles",
    category_id: categoryId,
    price: 299,
    sku: "bg012",
    weight: 750,
    weight_unit: "g",
  };
  assert.equal(createProductSchema.parse(validProduct).sku, "BG012");

  for (const sku of ["AB12", "ABC123", "AB-12", ""]) {
    assert.equal(
      createProductSchema.safeParse({ ...validProduct, sku }).success,
      false,
    );
  }
  assert.equal(createProductSchema.safeParse({ ...validProduct, sku: undefined }).success, false);
  assert.equal(updateProductSchema.safeParse({ sku: null }).success, false);
  assert.equal(updateProductSchema.parse({ sku: "xy123" }).sku, "XY123");
});

test("requires positive product weight and a supported unit", () => {
  const validProduct = {
    name: "Weighted product",
    sku: "WGT01",
    category_id: categoryId,
    price: 100,
    weight: "250",
    weight_unit: "g",
  };
  assert.equal(createProductSchema.parse(validProduct).weight, 250);
  assert.equal(
    createProductSchema.safeParse({
      ...validProduct,
      weight: undefined,
    }).success,
    false,
  );
  assert.equal(
    createProductSchema.safeParse({
      ...validProduct,
      weight_unit: "lb",
    }).success,
    false,
  );
  for (const weight of ["", "invalid", "0", "-1"]) {
    assert.equal(
      createProductSchema.safeParse({ ...validProduct, weight }).success,
      false,
    );
    assert.equal(
      updateProductSchema.safeParse({
        weight,
        weight_unit: "g",
      }).success,
      false,
    );
  }
  assert.deepEqual(
    updateProductSchema.parse({ weight: "1.5", weight_unit: "kg" }),
    { weight: 1.5, weight_unit: "kg" },
  );
  assert.equal(
    updateProductSchema.safeParse({ weight: 5, weight_unit: "lb" }).success,
    false,
  );
});

test("validates optional Rapido per-product prices including explicit free delivery", () => {
  const product = {
    name: "Local delivery product",
    sku: "RAP01",
    category_id: categoryId,
    price: 100,
    weight: 250,
    weight_unit: "g",
  };

  assert.equal(
    createProductSchema.parse({
      ...product,
      rapido_local_delivery_price: "12.50",
    }).rapido_local_delivery_price,
    12.5,
  );
  assert.equal(
    createProductSchema.parse({
      ...product,
      rapido_local_delivery_price: "0",
    }).rapido_local_delivery_price,
    0,
  );
  assert.equal(
    createProductSchema.parse({
      ...product,
      rapido_local_delivery_price: "",
    }).rapido_local_delivery_price,
    null,
  );
  assert.equal(
    updateProductSchema.parse({ rapido_local_delivery_price: null })
      .rapido_local_delivery_price,
    null,
  );
  for (const invalidPrice of ["-1", "1.001", "invalid"]) {
    assert.equal(
      updateProductSchema.safeParse({
        rapido_local_delivery_price: invalidPrice,
      }).success,
      false,
    );
  }
});

test("allows partial product updates", () => {
  assert.deepEqual(
    updateProductSchema.parse({
      active: "false",
    }),
    {
      active: false,
    },
  );
  assert.equal(updateProductSchema.safeParse({ badges: ["SALE"] }).success, false);
  assert.equal(
    updateProductSchema.safeParse({
      badges: ["FEATURED", "POPULAR"],
    }).success,
    false,
  );
  assert.deepEqual(updateProductSchema.parse({ badges: [] }).badges, []);
});

test("validates variant and image reorder values", () => {
  const variant = variantSchema.parse({
    variant_name: "Size 8",
    size: "8",
    sku: "SGB-008",
    price: "299",
    original_price: "349",
    stock: "15",
    display_order: "2",
  });
  assert.equal(variant.price, 299);
  assert.equal(variant.original_price, 349);
  assert.equal(variant.stock, 15);
  assert.equal(variant.display_order, 2);

  const reorder = imageReorderSchema.parse({
    items: [
      { id: "10000000-0000-4000-8000-000000000001", display_order: "1" },
      { id: "10000000-0000-4000-8000-000000000002", display_order: "2" },
    ],
  });
  assert.equal(reorder.items[0].display_order, 1);
});

test("validates complete variant rows on product updates", () => {
  const parsed = updateProductSchema.parse({
    variants: [
      {
        id: "10000000-0000-4000-8000-000000000001",
        variant_name: "Color",
        size: "Gold",
        sku: "GOLD-001",
        price: "199",
        stock: "25",
      },
    ],
  });
  assert.equal(parsed.variants[0].price, 199);
  assert.equal(parsed.variants[0].stock, 25);
  assert.equal(
    updateProductSchema.safeParse({
      variants: [
        {
          variant_name: "Size",
          size: "",
          price: "",
          stock: "",
        },
      ],
    }).success,
    false,
  );
  for (const row of [
    { variant_name: "Size", size: "2-4", price: "-1", stock: "1" },
    { variant_name: "Size", size: "2-6", price: "199", stock: "-1" },
    { variant_name: "Size", size: "2-8", price: "199", stock: "1.5" },
  ]) {
    assert.equal(
      updateProductSchema.safeParse({ variants: [row] }).success,
      false,
    );
  }
});

test("validates optional category and subcategory filters for public product lists", () => {
  assert.deepEqual(
    publicProductListQuerySchema.parse({
      category_id: categoryId,
      subcategory_id: subcategoryId,
    }),
    {
      category_id: categoryId,
      subcategory_id: subcategoryId,
      page: 1,
      limit: 20,
      sort: "display_order",
    },
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({ category_id: "not-a-uuid" })
      .success,
    false,
  );
});

test("validates fixed category and subcategory route scopes", () => {
  const parsed = publicProductListQuerySchema.parse({
    scope_category_id: categoryId,
    scope_subcategory_id: subcategoryId,
    limit: "20",
  });
  assert.equal(parsed.scope_category_id, categoryId);
  assert.equal(parsed.scope_subcategory_id, subcategoryId);
  assert.equal(
    publicProductListQuerySchema.safeParse({
      scope_subcategory_id: subcategoryId,
    }).success,
    false,
  );
});

test("validates related product limits and defaults to four", () => {
  assert.deepEqual(relatedProductsQuerySchema.parse({}), { limit: 4 });
  assert.deepEqual(relatedProductsQuerySchema.parse({ limit: "2" }), {
    limit: 2,
  });
  assert.equal(relatedProductsQuerySchema.safeParse({ limit: "0" }).success, false);
  assert.equal(relatedProductsQuerySchema.safeParse({ limit: "5" }).success, false);
});

test("parses public product pagination, availability, and sort filters", () => {
  assert.deepEqual(publicProductListQuerySchema.parse({}), {
    page: 1,
    limit: 20,
    sort: "display_order",
  });
  assert.deepEqual(
    publicProductListQuerySchema.parse({
      page: "3",
      limit: "20",
      available: "true",
      sort: "price_asc",
      q: " bangles ",
    }),
    {
      page: 3,
      limit: 20,
      available: true,
      sort: "price_asc",
      q: "bangles",
    },
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({ page: "0" }).success,
    false,
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({ limit: "101" }).success,
    false,
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({ available: "sometimes" }).success,
    false,
  );
  assert.equal(
    publicProductListQuerySchema.safeParse({ sort: "price_sql" }).success,
    false,
  );
  for (const sort of ["best_selling", "highest_rated"]) {
    assert.equal(publicProductListQuerySchema.parse({ sort }).sort, sort);
  }

  const shopSortValues = [
    "featured",
    "popular",
    "bestseller",
    "new",
    "name_asc",
    "name_desc",
    "price_asc",
    "price_desc",
    "date_asc",
    "date_desc",
  ];
  for (const sortBy of shopSortValues) {
    assert.equal(
      publicProductListQuerySchema.parse({ sortBy }).sortBy,
      sortBy,
    );
  }
  assert.equal(
    publicProductListQuerySchema.safeParse({ sortBy: "untrusted_order" })
      .success,
    false,
  );
});

test("validates normalized SKU availability queries and optional edit exclusion", () => {
  assert.deepEqual(
    skuAvailabilityQuerySchema.parse({
      sku: "sku01",
      exclude_id: categoryId,
    }),
    {
      sku: "SKU01",
      exclude_id: categoryId,
    },
  );
  assert.equal(
    skuAvailabilityQuerySchema.safeParse({ sku: "INVALID" }).success,
    false,
  );
});

test("validates product search queries", () => {
  assert.deepEqual(productSearchQuerySchema.parse({ q: "  earrings " }), {
    q: "earrings",
    page: 1,
    limit: 20,
    sort: "display_order",
  });
  assert.equal(productSearchQuerySchema.safeParse({ q: " " }).success, false);
  assert.equal(
    productSearchQuerySchema.safeParse({ q: "a".repeat(101) }).success,
    false,
  );
});

const shippingBase = {
  name: "Gold Bangle",
  sku: "BNG01",
  category_id: categoryId,
  price: 999,
  stock: 3,
  weight: 20,
  weight_unit: "g",
};

test("product weight is required but package dimensions are optional", () => {
  assert.equal(createProductSchema.safeParse(shippingBase).success, true);
  assert.equal(
    createProductSchema.safeParse({ ...shippingBase, package_length_cm: "", package_width_cm: null }).success,
    true,
  );
  const { weight, ...noWeight } = shippingBase;
  assert.equal(createProductSchema.safeParse(noWeight).success, false);
  assert.equal(createProductSchema.safeParse({ ...shippingBase, weight: 0 }).success, false);
});

test("package dimensions must be positive numbers", () => {
  const full = { package_length_cm: 10, package_width_cm: 5, package_height_cm: 2 };
  assert.equal(createProductSchema.safeParse({ ...shippingBase, ...full }).success, true);
  for (const bad of [0, -3, "abc"]) {
    assert.equal(
      createProductSchema.safeParse({ ...shippingBase, ...full, package_width_cm: bad }).success,
      false,
      `width ${bad} should be rejected`,
    );
  }
});
