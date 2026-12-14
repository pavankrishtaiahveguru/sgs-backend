const { z } = require("zod");

const activeValue = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const categoryFields = {
  name: z.string().trim().min(2).max(150),
  slug: z.string().trim().max(180).optional().default(""),
  description: z.string().trim().max(1000).optional().default(""),
  display_order: z.coerce.number().int().min(0).default(0),
  active: activeValue.optional().default(true),
};

const createCategorySchema = z.object(categoryFields);
const updateCategorySchema = z.object({
  name: z.string().trim().min(2).max(150).optional(),
  slug: z.string().trim().max(180).optional(),
  description: z.string().trim().max(1000).optional(),
  display_order: z.coerce.number().int().min(0).optional(),
  active: activeValue.optional(),
});

const categoryStatusSchema = z.object({ active: activeValue });
const categoryOrderSchema = z.object({ display_order: z.coerce.number().int().min(0) });
const categoryIdParamsSchema = z.object({
  id: z.string().uuid("Category ID must be a valid UUID."),
});
const categorySlugParamsSchema = z.object({
  slug: z.string().trim().min(1).max(180),
});

module.exports = {
  createCategorySchema,
  updateCategorySchema,
  categoryStatusSchema,
  categoryOrderSchema,
  categoryIdParamsSchema,
  categorySlugParamsSchema,
};
