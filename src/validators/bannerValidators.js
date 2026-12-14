const { z } = require("zod");

const activeValue = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const bannerFields = {
  type: z.enum(["HOME", "CATEGORY"]),
  category_id: z.string().uuid().optional().nullable(),
  position: z.coerce.number().int().min(1).max(6),
  title: z.string().trim().min(1).max(220).optional().nullable(),
  eyebrow: z.string().trim().max(180).optional().nullable(),
  highlight: z.string().trim().max(180).optional().nullable(),
  description: z.string().trim().max(5000).optional().nullable(),
  alt_text: z.string().trim().max(250).optional().nullable(),
  active: activeValue.optional().default(true),
};

const createBannerSchema = z.object(bannerFields).superRefine((data, context) => {
  if (data.type === "CATEGORY" && !data.category_id) {
    context.addIssue({
      code: "custom",
      message: "Category ID is required for category banners.",
      path: ["category_id"],
    });
  }
  if (data.type === "HOME" && data.category_id) {
    context.addIssue({
      code: "custom",
      message: "Homepage banners cannot have a category.",
      path: ["category_id"],
    });
  }
  if (data.type === "HOME" && data.position > 6) {
    context.addIssue({ code: "custom", message: "Invalid banner position.", path: ["position"] });
  }
  if (data.type === "CATEGORY" && data.position > 3) {
    context.addIssue({ code: "custom", message: "Invalid banner position.", path: ["position"] });
  }
});

const updateBannerSchema = z.object({
  type: z.enum(["HOME", "CATEGORY"]).optional(),
  category_id: z.string().uuid().optional().nullable(),
  position: z.coerce.number().int().min(1).max(6).optional(),
  title: z.string().trim().min(1).max(220).optional().nullable(),
  eyebrow: z.string().trim().max(180).optional().nullable(),
  highlight: z.string().trim().max(180).optional().nullable(),
  description: z.string().trim().max(5000).optional().nullable(),
  alt_text: z.string().trim().max(250).optional().nullable(),
  active: activeValue.optional(),
}).refine((data) => Object.keys(data).length > 0, {
  message: "Provide at least one banner field to update.",
});

const bannerIdParamsSchema = z.object({
  id: z.string().uuid("Banner ID must be a valid UUID."),
});
const categoryIdParamsSchema = z.object({
  categoryId: z.string().uuid("Category ID must be a valid UUID."),
});
const reorderBannerSchema = z.object({
  type: z.enum(["HOME", "CATEGORY"]),
  category_id: z.string().uuid().optional().nullable(),
  items: z.array(z.object({
    id: z.string().uuid("Banner ID must be a valid UUID."),
    position: z.coerce.number().int().min(1).max(6),
  })).min(1).max(6).refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
    { message: "Banner IDs must be unique.", path: ["items"] },
  ).refine(
    (items) => new Set(items.map((item) => item.position)).size === items.length,
    { message: "Banner positions must be unique.", path: ["items"] },
  ),
});

module.exports = {
  createBannerSchema,
  updateBannerSchema,
  bannerIdParamsSchema,
  categoryIdParamsSchema,
  reorderBannerSchema,
};
