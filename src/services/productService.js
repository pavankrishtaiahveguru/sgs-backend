const productRepository = require("../repositories/productRepository");
const storageService = require("./storageService");
const AppError = require("../utils/appError");
const normalizeSlug = require("../utils/slug");

const ALLOWED_BADGES = new Set([
  "NEW",
  "POPULAR",
  "BESTSELLER",
  "FEATURED",
]);
const BADGE_FLAGS = [
  ["FEATURED", "featured"],
  ["POPULAR", "popular"],
  ["BESTSELLER", "bestseller"],
  ["NEW", "is_new"],
];

async function cleanupProductImages(imageUrls, operation) {
  let successful = true;
  for (const imageUrl of imageUrls.filter(Boolean)) {
    try {
      await storageService.deleteProductImage(imageUrl);
    } catch (error) {
      storageService.reportCleanupFailure(operation, error);
      successful = false;
    }
  }
  return successful;
}

// Removes stored files that nothing references any more.
async function removeUnreferencedImages(imageUrls, operation) {
  const unreferenced = await productRepository.getUnreferencedImages(
    imageUrls.filter(Boolean),
  );
  return cleanupProductImages(unreferenced, operation);
}

async function validateRelationships(
  categoryId,
  subcategoryId,
  nestedSubcategoryId = null,
) {
  const category = await productRepository.getCategory(categoryId);
  if (!category) throw new AppError("Category not found.", 404);
  if (nestedSubcategoryId && !subcategoryId) {
    throw new AppError(
      "A subcategory is required when assigning a nested subcategory.",
      400,
    );
  }
  if (subcategoryId) {
    const subcategory = await productRepository.getSubcategory(
      subcategoryId,
      categoryId,
    );
    if (!subcategory) {
      throw new AppError(
        "Subcategory not found or does not belong to the selected category.",
        400,
      );
    }
  }
  if (nestedSubcategoryId) {
    const nested = await productRepository.getNestedSubcategory(
      nestedSubcategoryId,
      subcategoryId,
    );
    if (!nested) {
      throw new AppError(
        "Nested subcategory not found or does not belong to the selected subcategory.",
        400,
      );
    }
  }
}

// Storefront filter: reject a nested subcategory that is inactive or does not
// belong to the selected subcategory/category instead of silently returning an
// unrelated or empty list.
async function validateNestedFilter(nestedId, subcategoryId, categoryId) {
  if (!nestedId) return;
  const match = await productRepository.getActiveNestedSubcategoryInScope(
    nestedId,
    subcategoryId,
    categoryId,
  );
  if (!match) {
    throw new AppError(
      "Nested subcategory not found or does not belong to the selected subcategory.",
      400,
    );
  }
}

// Storefront multi-select filter (global Shop): every selected subcategory must
// exist, be active and belong to one of the selected categories, and every
// selected nested style must be active and belong to one of the selected
// subcategories. Invalid hierarchies are rejected instead of returning an empty
// list that looks like "no products".
async function validateFilterHierarchy({
  categoryIds = [],
  subcategoryIds = [],
  nestedSubcategoryIds = [],
}) {
  const hierarchyError = (message) => new AppError(message, 400);
  if (subcategoryIds.length) {
    const found = await productRepository.getSubcategoriesByIds(subcategoryIds);
    const byId = new Map(found.map((row) => [row.id, row]));
    for (const id of subcategoryIds) {
      const row = byId.get(id);
      if (!row || row.active === false) {
        throw hierarchyError("Selected subcategory was not found.");
      }
      if (categoryIds.length && !categoryIds.includes(row.category_id)) {
        throw hierarchyError(
          "Selected subcategory does not belong to the selected category.",
        );
      }
    }
  }
  if (nestedSubcategoryIds.length) {
    if (!subcategoryIds.length) {
      throw hierarchyError(
        "Select a subcategory before filtering by nested subcategory.",
      );
    }
    const found =
      await productRepository.getNestedSubcategoriesByIds(nestedSubcategoryIds);
    const byId = new Map(found.map((row) => [row.id, row]));
    for (const id of nestedSubcategoryIds) {
      const row = byId.get(id);
      if (!row || row.active === false) {
        throw hierarchyError("Selected nested subcategory was not found.");
      }
      if (!subcategoryIds.includes(row.subcategory_id)) {
        throw hierarchyError(
          "Selected nested subcategory does not belong to the selected subcategory.",
        );
      }
    }
  }
}

function validatePricing(price, originalPrice) {
  if (price <= 0) throw new AppError("Price must be greater than 0.", 400);
  if (originalPrice !== null && originalPrice !== undefined) {
    if (originalPrice < price) {
      throw new AppError(
        "Original price must be greater than or equal to price.",
        400,
      );
    }
  }
  for (const badge of [] ) void badge;
}

function validateProductWeight(weight, weightUnit) {
  if (!Number.isFinite(weight) || weight <= 0) {
    throw new AppError("Product weight must be greater than 0.", 400);
  }
  if (!["g", "kg"].includes(weightUnit)) {
    throw new AppError("Select a valid product weight unit.", 400);
  }
}

const DIMENSION_FIELDS = ["package_length_cm", "package_width_cm", "package_height_cm"];

// Package dimensions are all-or-none, and a variant's weight needs its unit.
// `prefix` locates the entity in the request, e.g. "variants.2.".
function validateShippingInfo(entity, prefix = "") {
  const errors = [];
  const present = DIMENSION_FIELDS.filter(
    (field) => entity[field] !== null && entity[field] !== undefined,
  );
  if (present.length > 0 && present.length < DIMENSION_FIELDS.length) {
    for (const field of DIMENSION_FIELDS) {
      if (entity[field] === null || entity[field] === undefined) {
        errors.push({
          field: `${prefix}${field}`,
          message: "Enter length, width and height together, or leave all three blank.",
        });
      }
    }
  }
  if (prefix) {
    const hasWeight = entity.weight !== null && entity.weight !== undefined;
    const hasUnit = entity.weight_unit !== null && entity.weight_unit !== undefined;
    if (hasWeight !== hasUnit) {
      errors.push({
        field: `${prefix}${hasWeight ? "weight_unit" : "weight"}`,
        message: "Enter the shipping weight and its unit together, or leave both blank.",
      });
    }
  }
  if (errors.length) {
    throw new AppError("Shipping information is incomplete.", 400, errors);
  }
}

function validateBadges(badges = []) {
  if (!Array.isArray(badges)) {
    throw new AppError("Badges must be an array.", 400);
  }
  if (badges.length > 1) {
    throw new AppError("A product can have only one badge.", 400);
  }
  if (badges.some((badge) => !ALLOWED_BADGES.has(badge))) {
    throw new AppError("A badge value is not allowed.", 400);
  }
  return [...new Set(badges)];
}

function getProductBadgeFields(data, existing = {}) {
  let selectedBadge;
  if (data.badges !== undefined) {
    selectedBadge = validateBadges(data.badges)[0] || null;
  } else {
    const explicitlySelected = BADGE_FLAGS.filter(
      ([, field]) => data[field] === true,
    );
    if (explicitlySelected.length > 1) {
      throw new AppError("A product can have only one badge.", 400);
    }

    const selectedFlags =
      explicitlySelected.length > 0
        ? explicitlySelected
        : BADGE_FLAGS.filter(([, field]) =>
            Boolean(data[field] ?? existing[field]),
          );
    if (selectedFlags.length > 1) {
      throw new AppError("A product can have only one badge.", 400);
    }
    selectedBadge = selectedFlags[0]?.[0] || null;
  }

  return {
    badges: selectedBadge ? [selectedBadge] : [],
    featured: selectedBadge === "FEATURED",
    popular: selectedBadge === "POPULAR",
    bestseller: selectedBadge === "BESTSELLER",
    is_new: selectedBadge === "NEW",
  };
}

function validateVariants(variants = [], allowInheritedPrice = false) {
  const skuIndexes = new Map();
  const valueIndexes = new Map();
  const errors = [];
  variants.forEach((variant, index) => {
    if (variant.sku) {
      const previousIndex = skuIndexes.get(variant.sku);
      if (previousIndex !== undefined) {
        errors.push(
          { field: `variants.${previousIndex}.sku`, message: "Variant SKUs must be unique." },
          { field: `variants.${index}.sku`, message: "Variant SKUs must be unique." },
        );
      } else {
        skuIndexes.set(variant.sku, index);
      }
    }
    if (variant.size) {
      const valueKey = variant.size.trim().toLocaleLowerCase();
      const previousIndex = valueIndexes.get(valueKey);
      if (previousIndex !== undefined) {
        errors.push(
          { field: `variants.${previousIndex}.size`, message: "Variant values must be unique." },
          { field: `variants.${index}.size`, message: "Variant values must be unique." },
        );
      } else {
        valueIndexes.set(valueKey, index);
      }
    }
    if (!variant.variant_name?.trim()) {
      errors.push({
        field: `variants.${index}.variant_name`,
        message: "Variant name is required.",
      });
    }
    if (!variant.size?.trim()) {
      errors.push({
        field: `variants.${index}.size`,
        message: "Variant value is required.",
      });
    }
    if (
      variant.price === undefined ||
      (variant.price === null && (!allowInheritedPrice || !variant.id)) ||
      (variant.price !== null && variant.price !== undefined &&
        (!Number.isFinite(variant.price) || variant.price < 0))
    ) {
      errors.push({
        field: `variants.${index}.price`,
        message: "Variant price must be a valid non-negative amount.",
      });
    }
    if (!Number.isInteger(variant.stock) || variant.stock < 0) {
      errors.push({
        field: `variants.${index}.stock`,
        message: "Variant stock must be a non-negative integer.",
      });
    }
  });
  if (errors.length) {
    throw new AppError("Review the submitted variant rows.", 400, errors);
  }
  for (const variant of variants) {
    if (
      variant.original_price !== null &&
      variant.original_price !== undefined &&
      variant.price !== null &&
      variant.price !== undefined &&
      variant.original_price < variant.price
    ) {
      throw new AppError(
        "Variant original price must be greater than or equal to variant price.",
        400,
      );
    }
  }
}

async function requireUniqueSlug(slug, excludeId = null) {
  if (await productRepository.getProductBySlug(slug, excludeId)) {
    throw new AppError("A product with this slug already exists.", 409);
  }
}

async function requireUniqueProductSku(sku, excludeId = null) {
  if (await productRepository.getProductSkuOwner(sku, excludeId)) {
    throw new AppError("Product SKU must be unique.", 409);
  }
}

async function checkProductSkuAvailability(sku, excludeId = null) {
  const owner = await productRepository.getProductSkuOwner(sku, excludeId);
  return { available: !owner };
}

async function requireUniqueVariantSku(sku, excludeId = null) {
  if (await productRepository.getVariantSkuOwner(sku, excludeId)) {
    throw new AppError("Variant SKU must be unique.", 409);
  }
}

function normalizeImages(images = []) {
  if (images.length > 5) {
    throw new AppError("A product can have a maximum of 5 images", 400);
  }
  return images.map((image, index) => ({
    ...image,
    display_order: image.display_order ?? index + 1,
    is_primary: image.is_primary ?? index === 0,
  }));
}

async function listProducts() {
  return productRepository.getAllProducts({
    includeInactive: true,
    includeAdminFields: true,
  });
}

async function getProduct(id) {
  const product = await productRepository.getProductById(id, {
    includeAdminFields: true,
  });
  if (!product) throw new AppError("Product not found.", 404);
  return product;
}

async function getPublicProductBySlug(slug) {
  const product = await productRepository.getPublicProductBySlug(slug);
  if (!product) throw new AppError("Product not found.", 404);
  return product;
}

async function listPublicProducts({
  category_id,
  category,
  subcategory_id,
  subcategory,
  nested_subcategory,
  scope_category_id,
  scope_subcategory_id,
  nested_subcategory_id,
  scope_nested_subcategory_id,
  featured = false,
  q = null,
  available = null,
  availability,
  minPrice,
  maxPrice,
  badges,
  sort = "display_order",
  sortBy,
  page = 1,
  limit = 20,
} = {}) {
  if (
    Number.isFinite(minPrice) &&
    Number.isFinite(maxPrice) &&
    minPrice > maxPrice
  ) {
    throw new AppError("Minimum price cannot be greater than maximum price.", 400);
  }

  const nestedFilterId = scope_nested_subcategory_id || nested_subcategory_id;
  if (nestedFilterId) {
    await validateNestedFilter(
      nestedFilterId,
      scope_subcategory_id || subcategory_id,
      scope_category_id || category_id,
    );
  }

  await validateFilterHierarchy({
    categoryIds: category?.length
      ? category
      : scope_category_id
        ? [scope_category_id]
        : [],
    subcategoryIds: subcategory || [],
    nestedSubcategoryIds: nested_subcategory || [],
  });

  const repositoryOptions = {
    includeInactive: false,
    categoryId: category_id,
    subcategoryId: subcategory_id,
    featured,
    search: q,
    available,
    sort: sortBy || sort,
    page,
    limit,
  };
  if (scope_category_id) {
    repositoryOptions.scopeCategoryId = scope_category_id;
  }
  if (scope_subcategory_id) {
    repositoryOptions.scopeSubcategoryId = scope_subcategory_id;
  }
  if (nested_subcategory_id) {
    repositoryOptions.nestedSubcategoryId = nested_subcategory_id;
  }
  if (scope_nested_subcategory_id) {
    repositoryOptions.scopeNestedSubcategoryId = scope_nested_subcategory_id;
  }
  if (category) repositoryOptions.categoryIds = category;
  if (subcategory) repositoryOptions.subcategoryIds = subcategory;
  if (nested_subcategory) {
    repositoryOptions.nestedSubcategoryIds = nested_subcategory;
  }
  if (availability) repositoryOptions.availability = availability;
  if (badges) repositoryOptions.badges = badges;
  if (Number.isFinite(minPrice)) repositoryOptions.minPrice = minPrice;
  if (Number.isFinite(maxPrice)) repositoryOptions.maxPrice = maxPrice;

  const result = await productRepository.getAllProducts(repositoryOptions);
  return {
    products: result.products,
    pagination: {
      page,
      limit,
      total: result.total,
      totalPages: Math.ceil(result.total / limit),
      hasMore: page * limit < result.total,
    },
  };
}

async function listPublicRelatedProducts(productId, limit = 4) {
  const currentProduct = await productRepository.getPublicProductIdById(productId);
  if (!currentProduct) throw new AppError("Product not found.", 404);

  const result = await productRepository.getAllProducts({
    includeInactive: false,
    relatedProductId: productId,
    page: 1,
    limit,
  });
  return result.products;
}

async function getPublicFilterOptions({
  category_id,
  subcategory_id,
  nested_subcategory_id,
} = {}) {
  await validateNestedFilter(nested_subcategory_id, subcategory_id, category_id);
  return productRepository.getProductFilterFacets({
    categoryId: category_id,
    subcategoryId: subcategory_id,
    nestedSubcategoryId: nested_subcategory_id,
  });
}

async function createProduct(data) {
  await validateRelationships(
    data.category_id,
    data.subcategory_id,
    data.nested_subcategory_id,
  );
  validatePricing(data.price, data.original_price);
  validateProductWeight(data.weight, data.weight_unit);
  validateShippingInfo(data);
  data.variants.forEach((variant, index) =>
    validateShippingInfo(variant, `variants.${index}.`),
  );
  validateVariants(data.variants);

  const badgeFields = getProductBadgeFields(data);
  const images = normalizeImages(data.images);
  const slug = normalizeSlug(data.slug || data.name);
  if (!slug) throw new AppError("A valid product name or slug is required.", 400);
  await requireUniqueSlug(slug);
  await requireUniqueProductSku(data.sku);
  for (const [index, variant] of data.variants.entries()) {
    try {
      await requireUniqueVariantSku(variant.sku);
    } catch (error) {
      if (!(error instanceof AppError) || error.statusCode !== 409) throw error;
      throw new AppError(error.message, error.statusCode, [
        {
          field: `variants.${index}.sku`,
          message: error.message,
        },
      ]);
    }
  }

  const fields = {
    name: data.name,
    slug,
    sku: data.sku || null,
    description: data.description || null,
    short_description: data.short_description || null,
    category_id: data.category_id,
    subcategory_id: data.subcategory_id || null,
    nested_subcategory_id: data.nested_subcategory_id || null,
    price: data.price,
    original_price: data.original_price ?? null,
    weight: data.weight,
    weight_unit: data.weight_unit,
    package_length_cm: data.package_length_cm ?? null,
    package_width_cm: data.package_width_cm ?? null,
    package_height_cm: data.package_height_cm ?? null,
    rapido_local_delivery_price: data.rapido_local_delivery_price ?? null,
    discount:
      data.original_price && data.original_price > data.price
        ? ((data.original_price - data.price) / data.original_price) * 100
        : 0,
    ...badgeFields,
    sale:
      Boolean(data.sale) ||
      Boolean(data.original_price && data.original_price > data.price),
    active: Boolean(data.active),
    stock: data.variants.length ? 0 : data.stock,
  };
  return productRepository.createProductWithChildren(fields, images, data.variants);
}

async function updateProduct(id, data, adminId = null) {
  const existing = await productRepository.getProductById(id);
  if (!existing) throw new AppError("Product not found.", 404);

  const categoryId = data.category_id ?? existing.category_id;
  const subcategoryId =
    data.subcategory_id !== undefined
      ? data.subcategory_id
      : existing.subcategory_id;
  // The nested subcategory always belongs to one subcategory. If the caller
  // moves the product to another subcategory without choosing a nested one,
  // the previous nested assignment no longer applies and is cleared.
  let nestedSubcategoryId =
    data.nested_subcategory_id !== undefined
      ? data.nested_subcategory_id
      : existing.nested_subcategory_id;
  if (
    data.nested_subcategory_id === undefined &&
    (subcategoryId || null) !== (existing.subcategory_id || null)
  ) {
    nestedSubcategoryId = null;
  }
  await validateRelationships(categoryId, subcategoryId, nestedSubcategoryId);
  if (nestedSubcategoryId !== existing.nested_subcategory_id) {
    data = { ...data, nested_subcategory_id: nestedSubcategoryId };
  }

  const price = data.price ?? existing.price;
  const originalPrice =
    data.original_price !== undefined
      ? data.original_price
      : existing.original_price;
  validatePricing(price, originalPrice);
  const weight =
    data.weight !== undefined ? data.weight : existing.weight;
  const weightUnit =
    data.weight_unit !== undefined ? data.weight_unit : existing.weight_unit;
  if (
    (weight !== null && weight !== undefined) ||
    (weightUnit !== null && weightUnit !== undefined)
  ) {
    validateProductWeight(weight, weightUnit);
  }

  validateShippingInfo(
    Object.fromEntries(
      DIMENSION_FIELDS.map((field) => [
        field,
        data[field] !== undefined ? data[field] : existing[field],
      ]),
    ),
  );
  if (data.variants !== undefined) {
    data.variants.forEach((variant, index) =>
      validateShippingInfo(variant, `variants.${index}.`),
    );
    validateVariants(data.variants, true);
  }

  const fields = {};
  const shouldUpdateSlug = data.slug !== undefined || data.name !== undefined;
  if (shouldUpdateSlug) {
    const slugSource =
      data.slug !== undefined
        ? data.slug || data.name || existing.slug
        : data.name && data.name !== existing.name
          ? data.name
          : existing.slug;
    const slug = normalizeSlug(slugSource);
    if (!slug) {
      throw new AppError("A valid product name or slug is required.", 400);
    }
    await requireUniqueSlug(slug, id);
    fields.slug = slug;
  }

  const sku = data.sku !== undefined ? data.sku : existing.sku;
  await requireUniqueProductSku(sku, id);

  for (const column of [
    "name",
    "description",
    "short_description",
    "category_id",
    "subcategory_id",
    "nested_subcategory_id",
    "price",
    "original_price",
    "weight",
    "weight_unit",
    ...DIMENSION_FIELDS,
    "rapido_local_delivery_price",
    "sku",
    "stock",
    "active",
    "featured",
    "popular",
    "bestseller",
    "is_new",
    "sale",
  ]) {
    if (data[column] !== undefined) fields[column] = data[column];
  }
  if (data.variants !== undefined) {
    for (const [index, variant] of data.variants.entries()) {
      try {
        await requireUniqueVariantSku(variant.sku, variant.id || null);
      } catch (error) {
        if (!(error instanceof AppError) || error.statusCode !== 409) throw error;
        throw new AppError(error.message, error.statusCode, [
          {
            field: `variants.${index}.sku`,
            message: error.message,
          },
        ]);
      }
    }
    fields.stock = data.variants.length ? 0 : data.stock ?? existing.stock;
  }
  if (
    data.badges !== undefined ||
    BADGE_FLAGS.some(([, field]) => data[field] !== undefined)
  ) {
    Object.assign(fields, getProductBadgeFields(data, existing));
  }

  if (fields.original_price !== undefined) {
    fields.discount =
      fields.original_price !== null &&
      fields.original_price > (fields.price ?? price)
        ? ((fields.original_price - (fields.price ?? price)) /
            fields.original_price) *
          100
        : 0;
  }
  if (fields.price !== undefined && originalPrice !== null) {
    fields.discount =
      originalPrice > fields.price
        ? ((originalPrice - fields.price) / originalPrice) * 100
        : 0;
  }
  if (
    fields.price !== undefined ||
    fields.original_price !== undefined ||
    data.sale !== undefined
  ) {
    fields.sale =
      data.sale !== undefined
        ? Boolean(data.sale)
        : Boolean(originalPrice && originalPrice > (fields.price ?? price));
  }

  return productRepository.updateProduct(id, fields, data.variants, adminId);
}

async function deleteProduct(id) {
  let deletion;
  try {
    deletion = await productRepository.deleteProductIfUnused(id);
  } catch (error) {
    if (error.code === "23001" || error.code === "23503") {
      throw new AppError(
        "This product is still referenced by historical data and cannot be permanently deleted. You can deactivate it instead.",
        409,
      );
    }
    throw error;
  }

  if (deletion.status === "not_found") {
    throw new AppError("Product not found.", 404);
  }
  if (deletion.status === "blocked") {
    const reason =
      deletion.hasOrders && deletion.hasReviews
        ? "existing orders and review history"
        : deletion.hasOrders
          ? "existing orders"
          : "review history";
    throw new AppError(
      `This product is associated with ${reason} and cannot be permanently deleted. You can deactivate it instead.`,
      409,
    );
  }
  if (
    !(await cleanupProductImages(deletion.images, "Product deletion"))
  ) {
    throw new AppError(
      "Product was deleted, but an image could not be removed from storage.",
      502,
    );
  }
}

async function addImages(id, images) {
  const existing = await productRepository.getProductById(id);
  if (!existing) throw new AppError("Product not found.", 404);
  const existingCount = await productRepository.countProductImageUsage(id);
  if (existingCount + images.length > 5) {
    throw new AppError("A product can have a maximum of 5 images", 400);
  }
  return productRepository.addProductImages(id, images);
}

async function uploadImages(productId, files) {
  const existing = await productRepository.getProductById(productId);
  if (!existing) throw new AppError("Product not found.", 404);
  if (!files?.length) throw new AppError("Select at least one product image.", 400);

  const existingCount = await productRepository.countProductImageUsage(productId);
  if (existingCount + files.length > 5) {
    throw new AppError("A product can have a maximum of 5 images", 400);
  }

  const uploaded = [];
  try {
    for (const file of files) {
      uploaded.push(
        await storageService.uploadProductImage({ productId, file }),
      );
    }
  } catch (error) {
    await cleanupProductImages(uploaded, "Product image upload rollback");
    throw error;
  }

  try {
    await productRepository.addProductImages(
      productId,
      uploaded.map((image_url) => ({
        image_url,
        alt_text: existing.name,
      })),
    );
  } catch (error) {
    await cleanupProductImages(uploaded, "Product image database rollback");
    throw error;
  }
  return productRepository.getProductById(productId);
}

async function deleteImage(productId, imageId) {
  if (!(await productRepository.getProductById(productId))) {
    throw new AppError("Product not found.", 404);
  }
  const deleted = await productRepository.deleteProductImage(productId, imageId);
  if (!deleted) throw new AppError("Product image not found.", 404);
  if (
    !(await removeUnreferencedImages([deleted.image_url], "Product image removal"))
  ) {
    throw new AppError("Unable to remove the image from storage.", 503);
  }
  return productRepository.getProductById(productId);
}

async function reorderImages(productId, items) {
  if (!(await productRepository.getProductById(productId))) {
    throw new AppError("Product not found.", 404);
  }
  const images = await productRepository.reorderProductImages(productId, items);
  if (!images) throw new AppError("Product image not found.", 404);
  return images;
}

async function createVariant(productId, variant) {
  if (!(await productRepository.getProductById(productId))) {
    throw new AppError("Product not found.", 404);
  }
  await requireUniqueVariantSku(variant.sku);
  validateShippingInfo(variant, "variant.");
  return productRepository.createVariant(productId, variant);
}

async function updateVariant(productId, variantId, data) {
  if (!(await productRepository.getProductById(productId))) {
    throw new AppError("Product not found.", 404);
  }
  const existing = await productRepository.getVariant(productId, variantId);
  if (!existing) throw new AppError("Product variant not found.", 404);
  if (data.sku !== undefined) {
    await requireUniqueVariantSku(data.sku, variantId);
  }
  validateShippingInfo(
    Object.fromEntries(
      ["weight", "weight_unit", ...DIMENSION_FIELDS].map((field) => [
        field,
        data[field] !== undefined ? data[field] : existing[field],
      ]),
    ),
    "variant.",
  );
  const updated = await productRepository.updateVariant(productId, variantId, data);
  if (!updated) throw new AppError("Product variant not found.", 404);
  return updated;
}

async function deleteVariant(productId, variantId) {
  if (!(await productRepository.getProductById(productId))) {
    throw new AppError("Product not found.", 404);
  }
  const deleted = await productRepository.deleteVariant(productId, variantId);
  if (!deleted) {
    throw new AppError(
      "Product variant not found or is in use by historical orders.",
      409,
    );
  }
  if (deleted.image_url) {
    await removeUnreferencedImages([deleted.image_url], "Variant deletion");
  }
}

async function requireVariant(productId, variantId) {
  const variant = await productRepository.getVariant(productId, variantId);
  if (!variant) throw new AppError("Product variant not found.", 404);
  return variant;
}

async function uploadVariantImage(productId, variantId, file) {
  await requireVariant(productId, variantId);
  if (!file) throw new AppError("Select a variant image.", 400);

  const imageUrl = await storageService.uploadProductImage({ productId, file });
  let result;
  try {
    result = await productRepository.setVariantImage(productId, variantId, imageUrl);
  } catch (error) {
    await cleanupProductImages([imageUrl], "Variant image database rollback");
    throw error;
  }
  if (!result) {
    await cleanupProductImages([imageUrl], "Variant image database rollback");
    throw new AppError("Product variant not found.", 404);
  }
  await removeUnreferencedImages(
    [result.previousImageUrl],
    "Variant image replacement",
  );
  return productRepository.getProductById(productId, { includeAdminFields: true });
}

async function removeVariantImage(productId, variantId) {
  const result = await productRepository.setVariantImage(productId, variantId, null);
  if (!result) throw new AppError("Product variant not found.", 404);
  await removeUnreferencedImages([result.previousImageUrl], "Variant image removal");
  return productRepository.getProductById(productId, { includeAdminFields: true });
}

module.exports = {
  listProducts,
  getProduct,
  getPublicProductBySlug,
  listPublicProducts,
  listPublicRelatedProducts,
  getPublicFilterOptions,
  checkProductSkuAvailability,
  createProduct,
  updateProduct,
  deleteProduct,
  addImages,
  deleteImage,
  reorderImages,
  uploadImages,
  createVariant,
  updateVariant,
  deleteVariant,
  uploadVariantImage,
  removeVariantImage,
};
