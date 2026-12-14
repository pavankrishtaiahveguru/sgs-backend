const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { env } = require("../config/env");
const pool = require("../config/database");
const AppError = require("../utils/appError");
const generateOtp = require("../utils/generateOtp");
const userRepository = require("../repositories/userRepository");
const otpRepository = require("../repositories/otpRepository");
const emailService = require("./emailService");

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

  const rawOtp = generateOtp();
  const otpHash = await bcrypt.hash(rawOtp, 10);
  await otpRepository.create({
    email,
    otpHash,
    purpose,
    payload,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  await emailService.sendOtp(email, rawOtp);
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
    if (!record || new Date(record.expires_at).getTime() <= Date.now()) {
      throw new AppError("The OTP is invalid or has expired.", 400);
    }
    if (record.attempt_count >= 5) {
      throw new AppError("The maximum number of OTP attempts has been reached.", 429);
    }

    const matches = await bcrypt.compare(otp, record.otp_hash);
    if (!matches) {
      await otpRepository.incrementAttempts(record.id, client);
      await client.query("COMMIT");
      transactionOpen = false;
      throw new AppError("The OTP is invalid or has expired.", 400);
    }

    let user;
    if (purpose === "signup") {
      if (!record.payload) throw new AppError("Signup verification data is missing.", 400);
      user = await userRepository.create(record.payload, client);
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
