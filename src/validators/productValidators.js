const { z } = require("zod");

const activeValue = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const optionalBooleanQueryValue = z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean().optional());

const badgeValues = ["NEW", "POPULAR", "BESTSELLER", "FEATURED"];
const productSkuSchema = z
  .string()
  .trim()
  .transform((sku) => sku.toUpperCase())
  .pipe(
    z
      .string()
      .regex(/^[A-Z0-9]{5}$/, "SKU must contain exactly 5 uppercase letters or numbers."),
  );
const badgesSchema = z
  .array(z.enum(badgeValues))
  .max(1)
  .optional();

function requiredNumber(validation) {
  return z.preprocess(
    (value) =>
      value === null ||
      (typeof value === "string" && value.trim() === "")
        ? undefined
        : value,
    z.coerce.number().finite().pipe(validation),
  );
}

const rapidoPriceValueSchema = z
  .union([
    z.number().finite(),
    z.string().trim().regex(/^\d+(?:\.\d{1,2})?$/).transform(Number),
  ])
  .pipe(
    z
      .number()
      .finite()
      .min(0)
      .max(9999999999.99)
      .refine(
        (value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-7,
        "Use at most two decimal places.",
      ),
  );
const rapidoLocalDeliveryPriceSchema = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim() === "" ? null : value,
  z.union([z.null(), rapidoPriceValueSchema]),
);

const blankToNull = (value) =>
  typeof value === "string" && value.trim() === "" ? null : value;
const optionalDimension = z.preprocess(
  blankToNull,
  z.union([z.null(), z.coerce.number().finite().positive().max(300)]).optional(),
);
// Package dimensions in centimetres. Completeness (all three or none) is
// checked in productService so partial edits can be merged with stored values.
const packageDimensionShape = {
  package_length_cm: optionalDimension,
  package_width_cm: optionalDimension,
  package_height_cm: optionalDimension,
};
const variantShippingShape = {
  weight: z.preprocess(
    blankToNull,
    z.union([z.null(), z.coerce.number().finite().positive().max(1000000)]).optional(),
  ),
  weight_unit: z.preprocess(
    blankToNull,
    z.union([z.null(), z.enum(["g", "kg"])]).optional(),
  ),
  ...packageDimensionShape,
};

const productVariantSchema = z.object({
  ...variantShippingShape,
  variant_name: z.string().trim().min(1).max(120),
  size: z.string().trim().min(1).max(40),
  sku: z.string().trim().max(100).nullable().optional(),
  price: z.union([
    z.null(),
    requiredNumber(z.number().nonnegative()),
  ]),
  original_price: z.coerce.number().nonnegative().nullable().optional(),
  stock: requiredNumber(z.number().int().min(0)),
  active: activeValue.optional().default(true),
  display_order: z.coerce.number().int().min(0).optional(),
});
const productUpdateVariantSchema = productVariantSchema.extend({
  id: z.string().uuid().optional(),
  // Quantity the editor was showing; guards against saving a stale figure.
  previous_stock: z.number().int().min(0).optional(),
});

const variantSchema = z.object({
  ...variantShippingShape,
  id: z.string().uuid().optional(),
  variant_name: z.string().trim().min(1).max(120),
  size: z.string().trim().max(40).optional().nullable(),
  sku: z.string().trim().max(100).nullable().optional(),
  price: z.coerce.number().nonnegative().optional().nullable(),
  original_price: z.coerce.number().nonnegative().optional().nullable(),
  stock: z.coerce.number().int().min(0).optional().default(0),
  active: activeValue.optional().default(true),
  display_order: z.coerce.number().int().min(0).optional(),
});

const imageSchema = z.object({
  id: z.string().uuid().optional(),
  image_url: z.string().trim().min(1).max(2048),
  alt_text: z.string().trim().max(250).optional().nullable(),
  display_order: z.coerce.number().int().min(0).optional(),
  is_primary: z.boolean().optional(),
});

const createProductSchema = z.object({
  name: z.string().trim().min(2).max(200),
  slug: z.string().trim().max(220).optional().default(""),
  description: z.string().trim().max(5000).optional().nullable().default(null),
  short_description: z.string().trim().max(500).optional().nullable(),
  category_id: z.string().uuid("Category ID must be a valid UUID."),
  subcategory_id: z.string().uuid("Subcategory ID must be a valid UUID.").optional().nullable(),
  nested_subcategory_id: z
    .string()
    .uuid("Nested subcategory ID must be a valid UUID.")
    .optional()
    .nullable(),
  price: z.coerce.number().positive(),
  original_price: z.coerce.number().positive().optional().nullable(),
  weight: requiredNumber(z.number().positive()),
  weight_unit: z.enum(["g", "kg"]),
  ...packageDimensionShape,
  rapido_local_delivery_price: rapidoLocalDeliveryPriceSchema
    .optional()
    .default(null),
  sku: productSkuSchema,
  stock: z.coerce.number().int().min(0).optional().default(0),
  active: activeValue.optional().default(true),
  featured: activeValue.optional().default(false),
  popular: activeValue.optional().default(false),
  bestseller: activeValue.optional().default(false),
  is_new: activeValue.optional().default(false),
  sale: activeValue.optional().default(false),
  badges: badgesSchema,
  images: z.array(imageSchema).optional().default([]),
  variants: z.array(productVariantSchema).max(100).optional().default([]),
});

const updateProductSchema = z.object({
  name: z.string().trim().min(2).max(200).optional(),
  slug: z.string().trim().max(220).optional(),
  description: z.string().trim().max(5000).optional().nullable(),
  short_description: z.string().trim().max(500).optional().nullable(),
  category_id: z.string().uuid("Category ID must be a valid UUID.").optional(),
  subcategory_id: z.string().uuid("Subcategory ID must be a valid UUID.").optional().nullable(),
  nested_subcategory_id: z
    .string()
    .uuid("Nested subcategory ID must be a valid UUID.")
    .optional()
    .nullable(),
  price: z.coerce.number().positive().optional(),
  original_price: z.coerce.number().positive().optional().nullable(),
  weight: requiredNumber(z.number().positive()).optional(),
  weight_unit: z.enum(["g", "kg"]).optional(),
  ...packageDimensionShape,
  rapido_local_delivery_price: rapidoLocalDeliveryPriceSchema.optional(),
  sku: productSkuSchema.optional(),
  stock: z.coerce.number().int().min(0).optional(),
  active: activeValue.optional(),
  featured: activeValue.optional(),
  popular: activeValue.optional(),
  bestseller: activeValue.optional(),
  is_new: activeValue.optional(),
  sale: activeValue.optional(),
  badges: z.array(z.enum(badgeValues)).max(1).optional(),
  variants: z.array(productUpdateVariantSchema).max(100).optional(),
}).refine((data) => Object.keys(data).length > 0, {
  message: "Provide at least one product field to update.",
});

const productIdParamsSchema = z.object({
  id: z.string().uuid("Product ID must be a valid UUID."),
});
const productImageParamsSchema = z.object({
  id: z.string().uuid("Product ID must be a valid UUID."),
  imageId: z.string().uuid("Image ID must be a valid UUID."),
});
const variantIdParamsSchema = z.object({
  id: z.string().uuid("Product ID must be a valid UUID."),
  variantId: z.string().uuid("Variant ID must be a valid UUID."),
});
const imageReorderSchema = z.object({
  items: z.array(z.object({
    id: z.string().uuid("Image ID must be a valid UUID."),
    display_order: z.coerce.number().int().min(0),
  })).min(1).max(5).refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
    { message: "Image IDs must be unique.", path: ["items"] },
  ),
});

const queryList = (schema) =>
  z.preprocess((value) => {
    if (value === undefined || value === null || value === "") return undefined;
    const values = Array.isArray(value) ? value : String(value).split(",");
    const cleaned = values
      .map((item) => (typeof item === "string" ? item.trim() : item))
      .filter((item) => item !== "" && item !== undefined && item !== null);
    return cleaned.length ? cleaned : undefined;
  }, z.array(schema).optional());

const sortValues = [
  "display_order",
  "relevance",
  "featured",
  "popular",
  "bestseller",
  "new",
  "newest",
  "date_desc",
  "date_asc",
  "price_asc",
  "price_desc",
  "name_asc",
  "name_desc",
  "best_selling",
  "highest_rated",
];
const availabilityValues = ["in_stock", "out_of_stock"];

const publicProductListQuerySchema = z.object({
  category_id: z.string().uuid("Category ID must be a valid UUID.").optional(),
  scope_category_id: z
    .string()
    .uuid("Category ID must be a valid UUID.")
    .optional(),
  category: queryList(
    z.string().uuid("Category ID must be a valid UUID."),
  ),
  subcategory_id: z
    .string()
    .uuid("Subcategory ID must be a valid UUID.")
    .optional(),
  scope_subcategory_id: z
    .string()
    .uuid("Subcategory ID must be a valid UUID.")
    .optional(),
  nested_subcategory_id: z
    .string()
    .uuid("Nested subcategory ID must be a valid UUID.")
    .optional(),
  scope_nested_subcategory_id: z
    .string()
    .uuid("Nested subcategory ID must be a valid UUID.")
    .optional(),
  subcategory: queryList(
    z.string().uuid("Subcategory ID must be a valid UUID."),
  ),
  nested_subcategory: queryList(
    z.string().uuid("Nested subcategory ID must be a valid UUID."),
  ),
  q: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  available: optionalBooleanQueryValue,
  availability: queryList(z.enum(availabilityValues)),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  badges: queryList(z.enum(badgeValues)),
  sort: z.enum(sortValues).optional().default("display_order"),
  sortBy: z.enum(sortValues).optional(),
}).refine(
  (filters) =>
    !filters.scope_subcategory_id || filters.scope_category_id,
  {
    message: "Category scope is required when filtering by subcategory scope.",
    path: ["scope_category_id"],
  },
).refine(
  (filters) =>
    !(filters.scope_nested_subcategory_id || filters.nested_subcategory_id) ||
    ((filters.scope_subcategory_id || filters.subcategory_id) &&
      (filters.scope_category_id || filters.category_id)),
  {
    message:
      "Category and subcategory are required when filtering by nested subcategory.",
    path: ["scope_subcategory_id"],
  },
).refine(
  (filters) =>
    !filters.nested_subcategory?.length ||
    filters.subcategory?.length ||
    filters.scope_subcategory_id ||
    filters.subcategory_id,
  {
    message: "Select a subcategory before filtering by nested subcategory.",
    path: ["nested_subcategory"],
  },
);

const productFilterScopeQuerySchema = z
  .object({
    category_id: z.string().uuid("Category ID must be a valid UUID.").optional(),
    subcategory_id: z
      .string()
      .uuid("Subcategory ID must be a valid UUID.")
      .optional(),
    nested_subcategory_id: z
      .string()
      .uuid("Nested subcategory ID must be a valid UUID.")
      .optional(),
  })
  .refine((scope) => !scope.subcategory_id || scope.category_id, {
    message: "Category ID is required when filtering by subcategory.",
    path: ["category_id"],
  })
  .refine((scope) => !scope.nested_subcategory_id || scope.subcategory_id, {
    message: "Subcategory ID is required when filtering by nested subcategory.",
    path: ["subcategory_id"],
  });

const relatedProductsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(4).optional().default(4),
});

const skuAvailabilityQuerySchema = z.object({
  sku: productSkuSchema,
  exclude_id: z.string().uuid("Product ID must be a valid UUID.").optional(),
});

const productSearchQuerySchema = publicProductListQuerySchema.safeExtend({
  q: z.string().trim().min(1).max(100),
});

module.exports = {
  createProductSchema,
  updateProductSchema,
  variantSchema,
  productVariantSchema,
  productIdParamsSchema,
  productImageParamsSchema,
  variantIdParamsSchema,
  imageReorderSchema,
  publicProductListQuerySchema,
  productFilterScopeQuerySchema,
  relatedProductsQuerySchema,
  productSearchQuerySchema,
  skuAvailabilityQuerySchema,
  badgeValues,
};
