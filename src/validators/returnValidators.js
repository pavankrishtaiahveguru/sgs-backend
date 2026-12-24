const { z } = require("zod");

const lookupSchema = z.object({
  order_number: z.string().trim().min(4).max(32),
  contact: z.string().trim().min(5).max(254),
});

const submitSchema = z.object({
  token: z.string().min(10).max(2000),
  type: z.enum(["RETURN", "EXCHANGE"]),
  reason_code: z.string().trim().min(2).max(40).optional(),
  category: z.enum(["WRONG_DAMAGED", "CUSTOMER_RETURN"]).optional(),
  issue_type: z.enum(["WRONG_ITEM", "DAMAGED_ITEM", "DEFECTIVE_ITEM"]).optional(),
  comments: z.string().trim().max(1000).optional().default(""),
  items: z
    .array(
      z.object({
        order_item_id: z.string().uuid(),
        quantity: z.number().int().min(1).max(1000),
        replacement_variant_id: z.string().uuid().optional(),
      }),
    )
    .min(1)
    .max(50),
});

const simpleSubmitSchema = z.object({
  order_number: z.string().trim().min(4).max(32),
  contact: z.string().trim().min(5).max(254),
  type: z.enum(["RETURN", "EXCHANGE"]),
});

const tokenSchema = z.object({ token: z.string().min(10).max(2000) });

const listSchema = z.object({
  type: z.enum(["RETURN", "EXCHANGE"]).optional(),
  category: z.enum(["WRONG_DAMAGED", "CUSTOMER_RETURN", "EXCHANGE"]).optional(),
  overdue: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  status: z.string().trim().max(40).optional(),
  courier: z.enum(["DELHIVERY", "DTDC", "RAPIDO", "CUSTOMER_SELF", "OTHER"]).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  search: z.string().trim().max(80).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const noteSchema = z.object({ note: z.string().trim().max(500).optional() });
const rejectSchema = z.object({ reason: z.string().trim().min(3).max(500) });
const shipmentSchema = z.object({
  carrier: z.enum(["DELHIVERY", "DTDC", "RAPIDO", "CUSTOMER_SELF", "OTHER"]),
  tracking_number: z.string().trim().max(80).optional(),
  instructions: z.string().trim().max(500).optional(),
});
const shipmentUpdateSchema = z.object({
  status: z.enum(["PICKED_UP", "IN_TRANSIT"]),
  note: z.string().trim().max(500).optional(),
});
const inspectSchema = z.object({
  outcome: z.enum(["APPROVED", "REJECTED"]),
  notes: z.string().trim().max(1000).optional(),
});
const transportChargeSchema = z.object({
  amount_paise: z.number().int().min(0).max(100000000),
  reason: z.string().trim().max(500).optional(),
});
const transportCorrectionSchema = z.object({
  amount_paise: z.number().int().min(0).max(100000000),
  expected_paise: z.number().int().min(0),
  reason: z.string().trim().min(3).max(500),
});
const refundSchema = z.object({
  amount_paise: z.number().int().min(1).optional(),
  confirm: z.literal(true),
});
const policySchema = z.object({
  is_published: z.boolean(),
  policy_text: z.string().trim().max(10000).default(""),
  return_window_days: z.number().int().min(1).max(365).nullable().default(null),
  exchange_window_days: z.number().int().min(1).max(365).nullable().default(null),
  refund_includes_shipping: z.boolean().nullable().default(null),
  reverse_shipping_payer: z.enum(["CUSTOMER", "STORE"]).nullable().default(null),
  exchange_price_difference_mode: z
    .enum(["SAME_PRICE_ONLY", "COLLECT_DIFFERENCE"])
    .nullable()
    .default(null),
  excluded_notes: z.string().trim().max(5000).default(""),
});

const policyVersionParams = z.object({ version: z.coerce.number().int().min(1).max(1000000) });

module.exports = {
  policyVersionParams,
  lookupSchema,
  simpleSubmitSchema,
  submitSchema,
  tokenSchema,
  listSchema,
  noteSchema,
  rejectSchema,
  shipmentSchema,
  shipmentUpdateSchema,
  inspectSchema,
  refundSchema,
  transportChargeSchema,
  transportCorrectionSchema,
  policySchema,
};
