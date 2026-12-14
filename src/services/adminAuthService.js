const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const adminRepository = require("../repositories/adminRepository");

async function login({ email, password }) {
  const admin = await adminRepository.findByEmail(email);
  const passwordMatches =
    admin && (await bcrypt.compare(password, admin.password_hash));

  if (!admin || !passwordMatches) {
    throw new AppError("Invalid admin email or password.", 401);
  }
  if (admin.status !== "active") {
    throw new AppError("Your admin account is inactive.", 403);
  }
  if (!env.jwtSecret) {
    throw new AppError("Admin authentication is not configured.", 503);
  }

  const updatedAdmin = await adminRepository.updateLastLogin(admin.id);
  if (!updatedAdmin) {
    throw new AppError("Your admin account is inactive.", 403);
  }

  const token = jwt.sign(
    { sub: updatedAdmin.id, type: "admin", role: updatedAdmin.role },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn },
  );
  return { admin: updatedAdmin, token };
}

async function getCurrentAdmin(id) {
  const admin = await adminRepository.findById(id);
  if (!admin || admin.status !== "active") {
    throw new AppError("Your admin account is inactive.", 403);
  }
  return admin;
}

module.exports = { login, getCurrentAdmin };
