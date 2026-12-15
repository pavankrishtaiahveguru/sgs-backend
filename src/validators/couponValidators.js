const { z } = require("zod");

const booleanValue = z.preprocess(
  (value) => value === "true" ? true : value === "false" ? false : value,
  z.boolean(),
);

const dateValue = z.union([z.string().trim().min(1), z.null()]).optional().transform(
  (value) => value ? new Date(value) : null,
).refine((value) => value === null || !Number.isNaN(value.getTime()), {
  message: "Invalid date.",
});

const couponFields = {
  code: z.string().trim().toUpperCase().min(2).max(60).regex(/^[A-Z0-9_-]+$/),
  description: z.string().trim().max(1000).optional().nullable(),
  discount_type: z.enum(["percentage", "fixed"]),
  discount_value: z.coerce.number().positive(),
  minimum_order_amount: z.coerce.number().min(0).optional().default(0),
  maximum_order_amount: z.coerce.number().min(0).optional().nullable(),
  maximum_discount: z.coerce.number().min(0).optional().nullable(),
  usage_limit: z.coerce.number().int().min(0).optional().nullable(),
  per_customer_limit: z.coerce.number().int().positive().optional().default(1),
  first_order_only: booleanValue.optional().default(false),
  free_shipping: booleanValue.optional().default(false),
  start_date: dateValue,
  end_date: dateValue,
  active: booleanValue.optional().default(true),
  categories: z.array(z.string().uuid()).optional().default([]),
  subcategories: z.array(z.string().uuid()).optional().default([]),
  products: z.array(z.string().uuid()).optional().default([]),
};

const createCouponSchema = z.object(couponFields).refine(
  (value) => value.start_date === null || value.end_date === null || value.end_date > value.start_date,
  { message: "End date must be after the start date.", path: ["end_date"] },
).refine(
  (value) => value.discount_type !== "percentage" || value.discount_value <= 100,
  { message: "Percentage discount cannot exceed 100.", path: ["discount_value"] },
).refine(
  (value) => value.maximum_order_amount === null || value.maximum_order_amount === undefined || value.maximum_order_amount >= value.minimum_order_amount,
  { message: "Maximum order amount must not be below the minimum order amount.", path: ["maximum_order_amount"] },
);

const updateCouponSchema = z.object({
  code: z.string().trim().toUpperCase().min(2).max(60).regex(/^[A-Z0-9_-]+$/).optional(),
  description: z.string().trim().max(1000).optional().nullable(),
  discount_type: z.enum(["percentage", "fixed"]).optional(),
  discount_value: z.coerce.number().positive().optional(),
  minimum_order_amount: z.coerce.number().min(0).optional(),
  maximum_order_amount: z.coerce.number().min(0).optional().nullable(),
  maximum_discount: z.coerce.number().min(0).optional().nullable(),
  usage_limit: z.coerce.number().int().min(0).optional().nullable(),
  per_customer_limit: z.coerce.number().int().positive().optional(),
  first_order_only: booleanValue.optional(),
  free_shipping: booleanValue.optional(),
  start_date: dateValue,
  end_date: dateValue,
  active: booleanValue.optional(),
  categories: z.array(z.string().uuid()).optional(),
  subcategories: z.array(z.string().uuid()).optional(),
  products: z.array(z.string().uuid()).optional(),
}).refine(
  (value) => value.discount_type !== "percentage" || value.discount_value === undefined || value.discount_value <= 100,
  { message: "Percentage discount cannot exceed 100.", path: ["discount_value"] },
).refine(
  (value) => value.start_date === null || value.start_date === undefined || value.end_date === null || value.end_date === undefined || value.end_date > value.start_date,
  { message: "End date must be after the start date.", path: ["end_date"] },
);

const couponIdParamsSchema = z.object({
  id: z.string().uuid("Coupon ID must be a valid UUID."),
});

const couponStatusSchema = z.object({ active: booleanValue });

module.exports = {
  createCouponSchema,
  updateCouponSchema,
  couponIdParamsSchema,
  couponStatusSchema,
};
