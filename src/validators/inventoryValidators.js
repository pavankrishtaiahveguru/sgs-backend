const { z } = require("zod");

const inventoryAdjustSchema = z.object({
  product_id: z.string().uuid("Product ID must be a valid UUID."),
  variant_id: z.string().uuid("Variant ID must be a valid UUID.").optional().nullable(),
  type: z.enum(["add", "remove", "set"], {
    message: "Adjustment type must be add, remove or set.",
  }),
  quantity: z.coerce.number().int().min(0),
  reason: z.string().trim().max(500).optional().default(""),
});

const lowStockThresholdSchema = z.object({
  low_stock_threshold: z.coerce.number().int().min(0),
});

const inventoryVariantParamsSchema = z.object({
  variantId: z.string().uuid("Variant ID must be a valid UUID."),
});

module.exports = {
  inventoryAdjustSchema,
  lowStockThresholdSchema,
  inventoryVariantParamsSchema,
};
