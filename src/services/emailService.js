const { env } = require("../config/env");
const AppError = require("../utils/appError");
const emailTransport = require("./emailTransport");

// Customer OTP email. It uses the same Resend delivery service as every
// transactional email (services/emailTransport.js).
async function sendOtp(email, otp) {
  if (env.nodeEnv === "development" && env.devOtpEnabled) {
    console.info(`[DEV OTP] SGS CUSTOMER EMAIL OTP: ${otp}`);
    return;
  }
  if (!emailTransport.status().configured) {
    throw new AppError("Email delivery is not configured.", 503);
  }

  // No idempotency key: each OTP request is a new code the customer asked for.
  // A provider failure propagates (as before) and the API returns its generic
  // server error; the message carries no credentials.
  await emailTransport.send({
    to: email,
    subject: "Your Shringar General Store verification code",
    text: `Your verification code is ${otp}. It expires in 10 minutes.`,
  });
}

module.exports = { sendOtp };
