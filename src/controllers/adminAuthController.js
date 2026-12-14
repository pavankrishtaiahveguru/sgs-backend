const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const adminAuthService = require("../services/adminAuthService");
const { env } = require("../config/env");

const cookieOptions = {
  httpOnly: true,
  secure: env.cookieSecure || env.nodeEnv === "production",
  sameSite: env.nodeEnv === "production" ? "none" : "lax",
  path: "/",
};

const login = asyncHandler(async (request, response) => {
  const { admin, token } = await adminAuthService.login(request.body);
  response.cookie("sgs_admin_token", token, {
    ...cookieOptions,
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
  success(response, "Admin login successful", { admin });
});

const logout = (_request, response) => {
  response.clearCookie("sgs_admin_token", cookieOptions);
  success(response, "Logged out successfully");
};

const me = (request, response) => {
  const admin = request.admin;
  success(response, "Administrator fetched successfully.", { admin });
};

module.exports = { login, logout, me };
