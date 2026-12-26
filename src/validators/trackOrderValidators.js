const { z } = require("zod");

const orderNumber = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^SGS-\d{1,12}$/, "Enter the order number as shown in your email, for example SGS-100139.");

const contact = z
  .string()
  .trim()
  .max(254)
  .refine(
    (value) =>
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || /^(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/.test(value),
    "Enter the email address or mobile number used for the order.",
  );

const trackRequestSchema = z.object({ order_number: orderNumber, contact });
const trackVerifySchema = trackRequestSchema.extend({
  otp: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code."),
});

module.exports = { trackRequestSchema, trackVerifySchema };
