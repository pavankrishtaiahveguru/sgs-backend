const { z } = require("zod");

const submitReviewSchema = z.object({
  order_id: z.string().uuid("Order ID must be a valid UUID."),
  product_id: z.string().uuid("Product ID must be a valid UUID."),
  rating: z.coerce.number().int().min(1).max(5),
  title: z.string().trim().min(1).max(160),
  comment: z.string().trim().min(1).max(3000),
});

const submitGuestReviewSchema = submitReviewSchema;

const moderationSchema = z.object({
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  admin_note: z.string().trim().max(1000).optional().nullable(),
});

const reviewIdParamsSchema = z.object({
  id: z.string().uuid("Review ID must be a valid UUID."),
});

const reviewProductParamsSchema = z.object({
  productId: z.string().uuid("Product ID must be a valid UUID."),
});

const reviewFilterSchema = z.object({
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
});

module.exports = {
  submitReviewSchema,
  submitGuestReviewSchema,
  moderationSchema,
  reviewIdParamsSchema,
  reviewProductParamsSchema,
  reviewFilterSchema,
};
