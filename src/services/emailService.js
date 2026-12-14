const { transporter, isConfigured } = require("../config/smtp");
const { env } = require("../config/env");
const AppError = require("../utils/appError");

async function sendOtp(email, otp) {
  if (env.nodeEnv === "development" && env.devOtpEnabled) {
    console.info(`[DEV OTP] SGS CUSTOMER EMAIL OTP: ${otp}`);
    return;
  }
  if (!isConfigured || !transporter) {
    throw new AppError("Email delivery is not configured.", 503);
  }

  await transporter.sendMail({
    from: env.smtpFrom,
    to: email,
    subject: "Your Shringar General Store verification code",
    text: `Your verification code is ${otp}. It expires in 10 minutes.`,
  });
}

module.exports = { sendOtp };
