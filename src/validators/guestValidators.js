const { z } = require("zod");

const deliveryPincodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, "Enter a valid 6-digit delivery pincode.");
const deliveryServiceSchema = z.enum([
  "DELHIVERY_SURFACE",
  "DTDC_STANDARD",
  "RAPIDO_LOCAL",
]);

const guestIdentitySchema = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .regex(/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u),
  mobile: z.string().trim().regex(/^\+91[6-9]\d{9}$/),
  // Optional: order emails and tracking by one-time code need it.
  email: z.string().trim().toLowerCase().max(254).email("Enter a valid email address.").optional(),
});

const guestAddressSchema = z.object({
  label: z.string().trim().max(60).optional().nullable(),
  recipient_name: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .regex(/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u),
  mobile: z.string().trim().regex(/^\+91[6-9]\d{9}$/),
  address_line_1: z.string().trim().min(3).max(500),
  address_line_2: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(100),
  postal_code: deliveryPincodeSchema,
  country: z.string().trim().min(2).max(100).optional().default("India"),
});

const guestItemsSchema = z
  .array(
    z.object({
      slug: z.string().trim().min(1).max(200),
      variant: z.string().trim().max(120).optional().nullable(),
      variant_id: z.string().uuid().optional().nullable(),
      quantity: z.number().int().min(1).max(1000),
    }),
  )
  .min(1)
  .max(100);

const guestOrderFields = z.object({
  items: guestItemsSchema,
  coupon_code: z.string().trim().max(60).optional(),
  delivery_service: deliveryServiceSchema.optional(),
  guest: guestIdentitySchema,
  address: guestAddressSchema,
});

function validateGuestContact(value, context) {
  if (value.address.recipient_name !== value.guest.name) {
    context.addIssue({
      code: "custom",
      path: ["address", "recipient_name"],
      message: "Delivery name must match the guest name.",
    });
  }
  if (value.address.mobile !== value.guest.mobile) {
    context.addIssue({
      code: "custom",
      path: ["address", "mobile"],
      message: "Delivery mobile number must match the guest number.",
    });
  }
}

const guestCheckoutQuoteSchema = z
  .object({
    items: guestItemsSchema,
    coupon_code: z.string().trim().max(60).optional(),
    delivery_service: deliveryServiceSchema.optional(),
    guest_access_token: z.string().regex(/^[a-f\d]{64}$/i).optional(),
    delivery_pincode: deliveryPincodeSchema.optional(),
    postal_code: deliveryPincodeSchema.optional(),
    guest: guestIdentitySchema.optional(),
    address: guestAddressSchema.optional(),
  })
  .superRefine((value, context) => {
    const pincode =
      value.delivery_pincode || value.postal_code || value.address?.postal_code;
    if (!pincode) {
      context.addIssue({
        code: "custom",
        path: ["delivery_pincode"],
        message: "Enter a valid 6-digit delivery pincode.",
      });
    }
    if (value.guest && value.address) {
      validateGuestContact(value, context);
    }
    const explicitPincode = value.delivery_pincode || value.postal_code;
    if (
      value.delivery_pincode &&
      value.postal_code &&
      value.delivery_pincode !== value.postal_code
    ) {
      context.addIssue({
        code: "custom",
        path: ["delivery_pincode"],
        message: "Delivery pincode values do not match.",
      });
    }
    if (
      explicitPincode &&
      value.address?.postal_code &&
      explicitPincode !== value.address.postal_code
    ) {
      context.addIssue({
        code: "custom",
        path: [value.delivery_pincode ? "delivery_pincode" : "postal_code"],
        message: "Delivery pincode does not match the address.",
      });
    }
  });

const guestOrderSchema = guestOrderFields
  .extend({
    guest_access_token: z.string().regex(/^[a-f\d]{64}$/i),
    delivery_service: deliveryServiceSchema,
  })
  .superRefine(validateGuestContact);

const guestOrderIdParamsSchema = z.object({
  id: z.string().uuid("Order ID must be a valid UUID."),
});

const guestLogoutSchema = z.object({
  tokens: z
    .array(z.string().regex(/^[a-f\d]{64}$/i))
    .min(1)
    .max(1000),
});

module.exports = {
  guestCheckoutQuoteSchema,
  guestOrderSchema,
  guestOrderIdParamsSchema,
  guestLogoutSchema,
};
