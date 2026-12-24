const { test } = require("node:test");
const assert = require("node:assert/strict");
const productRepository = require("../src/repositories/productRepository");
const storageService = require("../src/services/storageService");
const productService = require("../src/services/productService");

const productId = "43191e3c-2911-4725-88ed-e3db64be37d6";

function mockDeletion(t, resultOrError) {
  const originalDelete = productRepository.deleteProductIfUnused;
  const originalDeleteImage = storageService.deleteProductImage;
  const removedImages = [];
  productRepository.deleteProductIfUnused = async () => {
    if (resultOrError instanceof Error) throw resultOrError;
    return resultOrError;
  };
  storageService.deleteProductImage = async (imageUrl) => {
    removedImages.push(imageUrl);
  };
  t.after(() => {
    productRepository.deleteProductIfUnused = originalDelete;
    storageService.deleteProductImage = originalDeleteImage;
  });
  return removedImages;
}

test("deletes unreferenced products and cleans their stored image files", async (t) => {
  const removedImages = mockDeletion(t, {
    status: "deleted",
    images: ["/uploads/products/product.png"],
  });

  await productService.deleteProduct(productId);

  assert.deepEqual(removedImages, ["/uploads/products/product.png"]);
});

test("explains order history as the product deletion blocker", async (t) => {
  mockDeletion(t, {
    status: "blocked",
    hasOrders: true,
    hasReviews: false,
  });

  await assert.rejects(
    productService.deleteProduct(productId),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.match(error.message, /existing orders/);
      assert.match(error.message, /deactivate it instead/i);
      return true;
    },
  );
});

test("explains review history as the product deletion blocker", async (t) => {
  mockDeletion(t, {
    status: "blocked",
    hasOrders: false,
    hasReviews: true,
  });

  await assert.rejects(
    productService.deleteProduct(productId),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.match(error.message, /review history/);
      assert.match(error.message, /deactivate it instead/i);
      return true;
    },
  );
});

test("maps remaining foreign-key restrictions to an actionable conflict", async (t) => {
  const error = new Error("Restricted by related record.");
  error.code = "23001";
  mockDeletion(t, error);

  await assert.rejects(
    productService.deleteProduct(productId),
    (result) => {
      assert.equal(result.statusCode, 409);
      assert.match(result.message, /historical data/);
      assert.match(result.message, /deactivate it instead/i);
      return true;
    },
  );
});

test("deactivates products without deleting their associated history", async (t) => {
  const originalMethods = {
    getProductById: productRepository.getProductById,
    getCategory: productRepository.getCategory,
    getProductBySlug: productRepository.getProductBySlug,
    getProductSkuOwner: productRepository.getProductSkuOwner,
    updateProduct: productRepository.updateProduct,
  };
  const existing = {
    id: productId,
    name: "Historical product",
    slug: "historical-product",
    sku: "HIST1",
    category_id: "10000000-0000-4000-8000-000000000001",
    subcategory_id: null,
    price: 100,
    original_price: null,
    active: true,
    badges: [],
  };
  let updatedFields;

  productRepository.getProductById = async () => existing;
  productRepository.getCategory = async (id) => ({ id });
  productRepository.getProductBySlug = async () => null;
  productRepository.getProductSkuOwner = async () => null;
  productRepository.updateProduct = async (_id, fields) => {
    updatedFields = fields;
    return { ...existing, ...fields };
  };
  t.after(() => {
    Object.assign(productRepository, originalMethods);
  });

  const result = await productService.updateProduct(productId, {
    active: false,
  });

  assert.equal(result.active, false);
  assert.equal(updatedFields.active, false);
  assert.equal(updatedFields.slug, undefined);
  assert.equal(updatedFields.badges, undefined);
  assert.equal(updatedFields.sale, undefined);
});

test("creates, edits, saves, and reloads supported badges independently from availability", async (t) => {
  const originalMethods = {
    getProductById: productRepository.getProductById,
    getCategory: productRepository.getCategory,
    getProductBySlug: productRepository.getProductBySlug,
    getProductSkuOwner: productRepository.getProductSkuOwner,
    createProductWithChildren: productRepository.createProductWithChildren,
    updateProduct: productRepository.updateProduct,
  };
  let createdFields;
  let storedProduct;

  productRepository.getProductById = async () => ({ ...storedProduct });
  productRepository.getCategory = async (id) => ({ id });
  productRepository.getProductBySlug = async () => null;
  productRepository.getProductSkuOwner = async () => null;
  productRepository.createProductWithChildren = async (fields) => {
    createdFields = fields;
    storedProduct = { id: productId, ...fields };
    return { ...storedProduct };
  };
  productRepository.updateProduct = async (_id, fields) => {
    storedProduct = { ...storedProduct, ...fields };
    return { ...storedProduct };
  };
  t.after(() => {
    Object.assign(productRepository, originalMethods);
  });

  const created = await productService.createProduct({
    name: "Discounted product",
    slug: "discounted-product",
    sku: "DISC1",
    category_id: "10000000-0000-4000-8000-000000000001",
    subcategory_id: null,
    price: 799,
    original_price: 1199,
    weight: 250,
    weight_unit: "g",
    stock: 5,
    active: false,
    featured: false,
    popular: false,
    bestseller: false,
    is_new: false,
    sale: true,
    badges: ["FEATURED"],
    images: [],
    variants: [],
  });

  assert.deepEqual(createdFields.badges, ["FEATURED"]);
  assert.equal(createdFields.featured, true);
  assert.equal(createdFields.popular, false);
  assert.equal(createdFields.sale, true);
  assert.equal(createdFields.weight, 250);
  assert.equal(createdFields.weight_unit, "g");
  assert.equal(createdFields.discount, ((1199 - 799) / 1199) * 100);

  await productService.updateProduct(created.id, {
    weight: 1.5,
    weight_unit: "kg",
  });
  assert.equal(storedProduct.weight, 1.5);
  assert.equal(storedProduct.weight_unit, "kg");

  await productService.updateProduct(created.id, { badges: ["NEW"] });
  assert.equal(storedProduct.active, false);
  assert.deepEqual(storedProduct.badges, ["NEW"]);
  assert.equal(storedProduct.is_new, true);
  assert.equal(storedProduct.featured, false);

  await productService.updateProduct(created.id, { active: true });
  const reloaded = await productService.getProduct(created.id);
  assert.equal(reloaded.active, true);
  assert.deepEqual(reloaded.badges, ["NEW"]);
  assert.equal(reloaded.is_new, true);
  assert.equal(reloaded.sale, true);
  assert.equal(reloaded.weight, 1.5);
  assert.equal(reloaded.weight_unit, "kg");
  assert.equal(reloaded.price, 799);
  assert.equal(reloaded.original_price, 1199);
  assert.equal(reloaded.discount, ((1199 - 799) / 1199) * 100);
});

test("keeps availability, selected badge, and discount data independent", async (t) => {
  const originalMethods = {
    getProductById: productRepository.getProductById,
    getCategory: productRepository.getCategory,
    getProductSkuOwner: productRepository.getProductSkuOwner,
    updateProduct: productRepository.updateProduct,
  };
  const original = {
    id: productId,
    name: "Discounted product",
    slug: "discounted-product",
    sku: "DISC1",
    category_id: "10000000-0000-4000-8000-000000000001",
    subcategory_id: null,
    price: 799,
    original_price: 1199,
    discount: 33.36,
    sale: true,
    active: false,
    badges: ["FEATURED"],
    featured: true,
    popular: false,
    bestseller: false,
    is_new: false,
  };
  let stored = { ...original };

  productRepository.getProductById = async () => ({ ...stored });
  productRepository.getCategory = async (id) => ({ id });
  productRepository.getProductSkuOwner = async () => null;
  productRepository.updateProduct = async (_id, fields) => {
    stored = { ...stored, ...fields };
    return { ...stored };
  };
  t.after(() => {
    Object.assign(productRepository, originalMethods);
  });

  const unchanged = {
    price: stored.price,
    original_price: stored.original_price,
    discount: stored.discount,
    sale: stored.sale,
    badges: stored.badges,
  };
  await productService.updateProduct(productId, { active: true });
  assert.equal(stored.active, true);
  assert.deepEqual(
    {
      price: stored.price,
      original_price: stored.original_price,
      discount: stored.discount,
      sale: stored.sale,
      badges: stored.badges,
    },
    unchanged,
  );

  await productService.updateProduct(productId, { badges: ["POPULAR"] });
  assert.equal(stored.active, true);
  assert.deepEqual(stored.badges, ["POPULAR"]);
  assert.equal(stored.popular, true);
  assert.equal(stored.featured, false);
  assert.equal(stored.sale, true);
  assert.equal(stored.price, 799);
  assert.equal(stored.original_price, 1199);
  assert.equal(stored.discount, 33.36);

  const supportedBadges = [
    null,
    "FEATURED",
    "POPULAR",
    "BESTSELLER",
    "NEW",
  ];
  for (const active of [true, false]) {
    for (const badge of supportedBadges) {
      const badgeFields = {
        badges: badge ? [badge] : [],
        featured: badge === "FEATURED",
        popular: badge === "POPULAR",
        bestseller: badge === "BESTSELLER",
        is_new: badge === "NEW",
      };
      await productService.updateProduct(productId, {
        active,
        ...badgeFields,
      });

      assert.equal(stored.active, active);
      assert.deepEqual(stored.badges, badge ? [badge] : []);
      assert.equal(stored.featured, badge === "FEATURED");
      assert.equal(stored.popular, badge === "POPULAR");
      assert.equal(stored.bestseller, badge === "BESTSELLER");
      assert.equal(stored.is_new, badge === "NEW");
      assert.equal(stored.sale, true);
      assert.equal(stored.price, 799);
      assert.equal(stored.original_price, 1199);
      assert.equal(stored.discount, 33.36);
    }
  }

  await assert.rejects(
    productService.updateProduct(productId, { badges: ["SALE"] }),
    (error) => error.statusCode === 400,
  );
});

test("returns public product pagination metadata from the filtered result count", async (t) => {
  const originalGetAllProducts = productRepository.getAllProducts;
  let filters;
  productRepository.getAllProducts = async (input) => {
    filters = input;
    return { products: [{ id: productId }], total: 41 };
  };
  t.after(() => {
    productRepository.getAllProducts = originalGetAllProducts;
  });

  const result = await productService.listPublicProducts({
    category_id: "10000000-0000-4000-8000-000000000001",
    scope_category_id: "20000000-0000-4000-8000-000000000001",
    scope_subcategory_id: "30000000-0000-4000-8000-000000000001",
    q: "bangles",
    available: true,
    sort: "price_asc",
    page: 2,
    limit: 20,
  });

  assert.deepEqual(filters, {
    includeInactive: false,
    categoryId: "10000000-0000-4000-8000-000000000001",
    subcategoryId: undefined,
    scopeCategoryId: "20000000-0000-4000-8000-000000000001",
    scopeSubcategoryId: "30000000-0000-4000-8000-000000000001",
    featured: false,
    search: "bangles",
    available: true,
    sort: "price_asc",
    page: 2,
    limit: 20,
  });
  assert.deepEqual(result, {
    products: [{ id: productId }],
    pagination: {
      page: 2,
      limit: 20,
      total: 41,
      totalPages: 3,
      hasMore: true,
    },
  });
});

test("requests a bounded set of storefront-visible related products", async (t) => {
  const originalMethods = {
    getAllProducts: productRepository.getAllProducts,
    getPublicProductIdById: productRepository.getPublicProductIdById,
  };
  const currentProduct = { id: productId };
  let options;
  productRepository.getPublicProductIdById = async () => currentProduct;
  productRepository.getAllProducts = async (input) => {
    options = input;
    return { products: [currentProduct], total: 1 };
  };
  t.after(() => {
    Object.assign(productRepository, originalMethods);
  });

  const products = await productService.listPublicRelatedProducts(productId, 3);

  assert.deepEqual(options, {
    includeInactive: false,
    relatedProductId: productId,
    page: 1,
    limit: 3,
  });
  assert.deepEqual(products, [currentProduct]);
});

test("does not return related products for a missing or inactive product", async (t) => {
  const originalMethods = {
    getAllProducts: productRepository.getAllProducts,
    getPublicProductIdById: productRepository.getPublicProductIdById,
  };
  productRepository.getPublicProductIdById = async () => null;
  productRepository.getAllProducts = async () => {
    throw new Error("Related products must not be queried for an invalid target.");
  };
  t.after(() => {
    Object.assign(productRepository, originalMethods);
  });

  await assert.rejects(
    productService.listPublicRelatedProducts(productId),
    (error) => error.statusCode === 404,
  );
});

test("sends product fields and variant rows to one repository update", async (t) => {
  const originalMethods = {
    getProductById: productRepository.getProductById,
    getCategory: productRepository.getCategory,
    getProductBySlug: productRepository.getProductBySlug,
    getProductSkuOwner: productRepository.getProductSkuOwner,
    getVariantSkuOwner: productRepository.getVariantSkuOwner,
    updateProduct: productRepository.updateProduct,
  };
  const variantId = "10000000-0000-4000-8000-000000000001";
  const existing = {
    id: productId,
    name: "Development Sample Product",
    slug: "development-sample-product",
    sku: "DS001",
    category_id: "10000000-0000-4000-8000-000000000001",
    subcategory_id: null,
    price: 199,
    original_price: null,
    stock: 0,
    active: true,
  };
  let updatedFields;
  let updatedVariants;

  productRepository.getProductById = async () => existing;
  productRepository.getCategory = async (id) => ({ id });
  productRepository.getProductBySlug = async () => null;
  productRepository.getProductSkuOwner = async () => null;
  productRepository.getVariantSkuOwner = async () => null;
  productRepository.updateProduct = async (_id, fields, variants) => {
    updatedFields = fields;
    updatedVariants = variants;
    return { ...existing, ...fields, variants };
  };
  t.after(() => {
    Object.assign(productRepository, originalMethods);
  });

  await productService.updateProduct(productId, {
    name: "Development Sample Product Revised",
    sku: "DS001",
    category_id: existing.category_id,
    price: 199,
    stock: 25,
    variants: [
      {
        id: variantId,
        variant_name: "Variant",
        size: "Default",
        sku: "DEMO-SAMPLE-001",
        price: 199,
        stock: 25,
        active: true,
      },
    ],
  });

  assert.equal(updatedFields.name, "Development Sample Product Revised");
  assert.equal(updatedFields.stock, 0);
  assert.equal(updatedVariants[0].id, variantId);
  assert.equal(updatedVariants[0].sku, "DEMO-SAMPLE-001");
});

function mockCategory(t) {
  const original = productRepository.getCategory;
  productRepository.getCategory = async () => ({ id: "c1" });
  t.after(() => {
    productRepository.getCategory = original;
  });
}

test("createProduct rejects partial dimensions before touching the database", async (t) => {
  mockCategory(t);
  const base = { price: 100, weight: 20, weight_unit: "g", variants: [] };
  for (const partial of [
    { package_length_cm: 10 },
    { package_length_cm: 10, package_width_cm: 5 },
    { package_height_cm: 2 },
  ]) {
    await assert.rejects(
      () => productService.createProduct({ ...base, ...partial }),
      (error) =>
        error.statusCode === 400 &&
        error.errors.some((issue) => /together/.test(issue.message)),
    );
  }
});

test("createProduct rejects a missing product weight", async (t) => {
  mockCategory(t);
  await assert.rejects(
    () => productService.createProduct({ price: 100, variants: [] }),
    (error) => error.statusCode === 400,
  );
});
