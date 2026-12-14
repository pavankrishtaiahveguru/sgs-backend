const AppError = require("../utils/appError");
const adminRepository = require("../repositories/adminRepository");

async function adminMiddleware(request, _response, next) {
  if (request.auth?.type !== "admin" || request.auth?.role !== "admin") {
    throw new AppError("Administrator access is required.", 403);
  }
  const admin = await adminRepository.findById(request.auth.sub);
  if (!admin || admin.status !== "active") {
    throw new AppError("Your admin account is inactive.", 403);
  }
  request.admin = admin;
  next();
}

module.exports = adminMiddleware;
