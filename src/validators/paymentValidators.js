const { z } = require("zod");

const paymentVerifySchema = z.object({
  razorpay_order_id: z.string().min(1).max(120),
  razorpay_payment_id: z.string().min(1).max(120),
  razorpay_signature: z.string().min(1).max(512),
});

module.exports = { paymentVerifySchema };
