const { z } = require("zod");

const activeValue = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const subcategoryIdField = z
  .string()
  .uuid("Subcategory ID must be a valid UUID.");

const createNestedSubcategorySchema = z.object({
  subcategory_id: subcategoryIdField,
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().max(140).optional().default(""),
  description: z.string().trim().max(1000).nullable().optional().default(""),
  image: z.string().trim().max(2048).nullable().optional().default(null),
  display_order: z.coerce.number().int().min(0).default(0),
  active: activeValue.optional().default(true),
});

const updateNestedSubcategorySchema = z
  .object({
    subcategory_id: subcategoryIdField.optional(),
    name: z.string().trim().min(2).max(120).optional(),
    slug: z.string().trim().max(140).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    image: z.string().trim().max(2048).nullable().optional(),
    display_order: z.coerce.number().int().min(0).optional(),
    active: activeValue.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one nested subcategory field to update.",
  });

const nestedSubcategoryIdParamsSchema = z.object({
  id: z.string().uuid("Nested subcategory ID must be a valid UUID."),
});

const nestedSubcategoryQuerySchema = z.object({
  category_id: z.string().uuid("Category ID must be a valid UUID.").optional(),
  subcategory_id: subcategoryIdField.optional(),
});

const publicNestedSubcategoryQuerySchema = z
  .object({
    category_id: z.string().uuid("Category ID must be a valid UUID.").optional(),
    subcategory_id: subcategoryIdField.optional(),
  })
  .refine((query) => query.category_id || query.subcategory_id, {
    message: "Provide a category_id or subcategory_id.",
    path: ["subcategory_id"],
  });

const reorderNestedSubcategoriesSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().uuid("Nested subcategory ID must be a valid UUID."),
        display_order: z.coerce.number().int().min(0),
      }),
    )
    .min(1)
    .max(500)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length,
      { message: "Nested subcategory IDs must be unique.", path: ["items"] },
    ),
});

module.exports = {
  createNestedSubcategorySchema,
  updateNestedSubcategorySchema,
  nestedSubcategoryIdParamsSchema,
  nestedSubcategoryQuerySchema,
  publicNestedSubcategoryQuerySchema,
  reorderNestedSubcategoriesSchema,
};
