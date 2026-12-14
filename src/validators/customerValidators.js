const { z } = require("zod");

const customerIdParamsSchema = z.object({
  id: z.string().uuid("Customer ID must be a valid UUID."),
});

const customerStatusSchema = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED"]),
});

const customerListQuerySchema = z.object({
  search: z.string().trim().max(254).optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

const customerProfileSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  mobile: z
    .string()
    .trim()
    .regex(/^\+?[0-9]{10,15}$/, "Phone number must contain 10 to 15 digits.")
    .optional(),
}).refine((value) => value.name !== undefined || value.mobile !== undefined, {
  message: "At least one profile field is required.",
});

const customerAddressSchema = z.object({
  label: z.enum(["Home", "Work", "Other"]).optional().nullable(),
  recipient_name: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .regex(/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u),
  mobile: z.string().trim().regex(/^(?:\+91)?[6-9]\d{9}$/),
  address_line_1: z.string().trim().min(3).max(500),
  address_line_2: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(100),
  postal_code: z.string().trim().regex(/^\d{6}$/),
  country: z.string().trim().max(100).optional().default("India"),
  is_default: z.boolean().optional().default(false),
});

const customerAddressUpdateSchema = customerAddressSchema.partial();

module.exports = {
  customerIdParamsSchema,
  customerStatusSchema,
  customerListQuerySchema,
  customerProfileSchema,
  customerAddressSchema,
  customerAddressUpdateSchema,
};
