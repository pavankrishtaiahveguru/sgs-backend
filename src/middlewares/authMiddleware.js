const jwt = require("jsonwebtoken");
const { env } = require("../config/env");
const AppError = require("../utils/appError");

function getToken(request) {
  const authorization = request.get("authorization");
  if (authorization?.startsWith("Bearer ")) {
    return authorization.slice(7);
  }
  if (request.originalUrl?.startsWith("/api/admin/")) {
    return request.cookies?.sgs_admin_token || null;
  }
  return request.cookies?.sgs_auth_token || null;
}

function authMiddleware(request, _response, next) {
  const token = getToken(request);
  if (!token) {
    next(new AppError("Authentication is required.", 401));
    return;
  }
  if (!env.jwtSecret) {
    next(new AppError("Authentication is not configured on this server.", 503));
    return;
  }

  try {
    request.auth = jwt.verify(token, env.jwtSecret);
    next();
  } catch {
    next(new AppError("The session is invalid or has expired.", 401));
  }
}

module.exports = authMiddleware;
