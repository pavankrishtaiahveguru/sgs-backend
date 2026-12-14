const { z } = require("zod");

const email = z.string().trim().email().max(254).transform((value) => value.toLowerCase());
const otp = z.string().regex(/^\d{6}$/, "OTP must contain exactly six digits.");

const signupSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email,
  mobile: z.string().trim().regex(/^\+?[0-9]{10,15}$/),
});

const sendOtpSchema = z.object({
  email,
  purpose: z.literal("login").default("login"),
});

const verifyOtpSchema = z.object({
  email,
  otp,
  purpose: z.enum(["login", "signup"]).default("login"),
});

const adminLoginSchema = z.object({
  email,
  password: z.string().min(1).max(128),
});

module.exports = { signupSchema, sendOtpSchema, verifyOtpSchema, adminLoginSchema };
