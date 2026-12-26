const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const authService = require("../services/authService");
const { env } = require("../config/env");
const { clearTrackingCookies } = require("../utils/trackingCookie");

const cookieOptions = {
  httpOnly: true,
  secure: env.cookieSecure || env.nodeEnv === "production",
  sameSite: env.nodeEnv === "production" ? "none" : "lax",
  path: "/",
};

function setCustomerCookie(response, token) {
  response.cookie("sgs_auth_token", token, {
    ...cookieOptions,
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

const signup = asyncHandler(async (request, response) => {
  await authService.signup(request.body);
  success(response, "Verification code sent.", {}, 202);
});

const sendOtp = asyncHandler(async (request, response) => {
  await authService.requestOtp(request.body);
  success(response, "Verification code sent.", {}, 202);
});

const verifyOtp = asyncHandler(async (request, response) => {
  const { user, token } = await authService.verifyOtp(request.body);
  setCustomerCookie(response, token);
  success(response, "Customer authenticated successfully.", { user });
});

const login = sendOtp;

const logout = (request, response) => {
  response.clearCookie("sgs_auth_token", cookieOptions);
  clearTrackingCookies(request, response);
  success(response, "Customer logged out successfully.");
};

const me = asyncHandler(async (request, response) => {
  const user = await authService.getCurrentUser(request.auth.sub);
  success(response, "Customer fetched successfully.", {
    user: {
      ...user,
      account_status: user.status === "suspended" ? "SUSPENDED" : "ACTIVE",
    },
  });
});

module.exports = { signup, sendOtp, verifyOtp, login, logout, me };
