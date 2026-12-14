const { z } = require("zod");

const activeValue = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const createSubcategorySchema = z.object({
  category_id: z.string().uuid("Category ID must be a valid UUID."),
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().max(140).optional().default(""),
  description: z.string().trim().max(1000).nullable().optional().default(""),
  image: z.string().trim().max(2048).nullable().optional().default(null),
  display_order: z.coerce.number().int().min(0).default(0),
  active: activeValue.optional().default(true),
});

const updateSubcategorySchema = z
  .object({
    category_id: z.string().uuid("Category ID must be a valid UUID.").optional(),
    name: z.string().trim().min(2).max(120).optional(),
    slug: z.string().trim().max(140).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    image: z.string().trim().max(2048).nullable().optional(),
    display_order: z.coerce.number().int().min(0).optional(),
    active: activeValue.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one subcategory field to update.",
  });

const subcategoryIdParamsSchema = z.object({
  id: z.string().uuid("Subcategory ID must be a valid UUID."),
});

const subcategoryQuerySchema = z.object({
  category_id: z
    .string()
    .uuid("Category ID must be a valid UUID.")
    .optional(),
});

const reorderSubcategoriesSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().uuid("Subcategory ID must be a valid UUID."),
        display_order: z.coerce.number().int().min(0),
      }),
    )
    .min(1)
    .max(500)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length,
      { message: "Subcategory IDs must be unique.", path: ["items"] },
    ),
});

module.exports = {
  createSubcategorySchema,
  updateSubcategorySchema,
  subcategoryIdParamsSchema,
  subcategoryQuerySchema,
  reorderSubcategoriesSchema,
};
