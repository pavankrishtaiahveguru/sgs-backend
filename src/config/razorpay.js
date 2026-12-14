const Razorpay = require("razorpay");
const { env } = require("./env");

const isConfigured = Boolean(env.razorpayKeyId && env.razorpayKeySecret);
const razorpay = isConfigured
  ? new Razorpay({
      key_id: env.razorpayKeyId,
      key_secret: env.razorpayKeySecret,
    })
  : null;

module.exports = { razorpay, isConfigured };