const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { env } = require("../config/env");
const pool = require("../config/database");
const AppError = require("../utils/appError");
const generateOtp = require("../utils/generateOtp");
const userRepository = require("../repositories/userRepository");
const otpRepository = require("../repositories/otpRepository");
const emailService = require("./emailService");

const OTP_TTL_MS = 10 * 60 * 1000;
// Shorter than the 42s countdown in the OTP screen so "Resend" always works.
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const OTP_HOURLY_LIMIT = 5;
const OTP_MAX_ATTEMPTS = 5;

function createToken(user, type = "customer") {
  if (!env.jwtSecret) throw new AppError("Authentication is not configured.", 503);
  return jwt.sign({ sub: user.id, type }, env.jwtSecret, {
    expiresIn: env.jwtExpiresIn,
  });
}

async function requestOtp({ email, purpose, payload = null }) {
  const user = await userRepository.findByEmail(email);
  if (purpose === "login" && user?.status === "suspended") {
    throw new AppError("Your account is currently suspended. Please contact support.", 403);
  }
  if (purpose === "signup" && user) {
    throw new AppError("An account with this email already exists.", 409);
  }
  if (purpose === "login" && !user) {
    throw new AppError("No account was found for this email.", 404);
  }

  if (purpose === "signup" && payload?.mobile && (await userRepository.findByMobile(payload.mobile))) {
    throw new AppError("An account with this mobile number already exists.", 409);
  }

  const rawOtp = generateOtp();
  const otpHash = await bcrypt.hash(rawOtp, 10);
  const issued = await otpRepository.issue({
    email,
    otpHash,
    purpose,
    payload,
    expiresAt: new Date(Date.now() + OTP_TTL_MS),
    cooldownMs: OTP_RESEND_COOLDOWN_MS,
    hourlyLimit: OTP_HOURLY_LIMIT,
  });
  if (issued.limited) throw new AppError(issued.limited, 429);
  try {
    await emailService.sendOtp(email, rawOtp);
  } catch (error) {
    // Never leave a valid code the customer did not receive.
    await otpRepository.discard(issued.record.id).catch(() => {});
    throw error;
  }
}

async function signup(input) {
  return requestOtp({ email: input.email, purpose: "signup", payload: input });
}

async function verifyOtp({ email, otp, purpose }) {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const record = await otpRepository.findLatestPending(email, purpose, client);
    // A code sent for order tracking does not sign anyone in.
    if (!record || record.payload?.scope === "order_tracking") {
      throw new AppError("The OTP is invalid. Please request a new code.", 400);
    }
    if (new Date(record.expires_at).getTime() <= Date.now()) {
      throw new AppError("This verification code has expired. Please request a new one.", 400);
    }
    if (record.attempt_count >= OTP_MAX_ATTEMPTS) {
      throw new AppError("The maximum number of OTP attempts has been reached.", 429);
    }

    const matches = await bcrypt.compare(otp, record.otp_hash);
    if (!matches) {
      await otpRepository.incrementAttempts(record.id, client);
      await client.query("COMMIT");
      transactionOpen = false;
      throw new AppError("The OTP is incorrect. Please check the code and try again.", 400);
    }

    let user;
    if (purpose === "signup") {
      if (!record.payload) throw new AppError("Signup verification data is missing.", 400);
      try {
        user = await userRepository.create(record.payload, client);
      } catch (error) {
        if (error.code === "23505") {
          throw new AppError("An account with this email or mobile number already exists.", 409);
        }
        throw error;
      }
    } else {
      user = await userRepository.findByEmail(email, client);
    }
    if (!user || user.status !== "active") {
      throw new AppError("This customer account is not active.", 403);
    }

    user.last_login_at = new Date();
    const updatedUser = await userRepository.updateLastLogin(user.id, client);
    if (!updatedUser) {
      throw new AppError("This customer account is not active.", 403);
    }
    const token = createToken(updatedUser);
    await otpRepository.markVerified(record.id, client);
    await otpRepository.invalidatePending(email, purpose, client);
    await client.query("COMMIT");
    transactionOpen = false;
    return { user, token };
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getCurrentUser(id) {
  const user = await userRepository.findById(id);
  if (!user) throw new AppError("Customer account was not found.", 404);
  if (user.status !== "active") throw new AppError("This customer account is not active.", 403);
  return user;
}

module.exports = { signup, requestOtp, verifyOtp, getCurrentUser };
