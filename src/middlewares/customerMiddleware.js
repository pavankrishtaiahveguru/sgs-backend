const AppError = require("../utils/appError");
const userRepository = require("../repositories/userRepository");

async function customerMiddleware(request, _response, next) {
  if (request.auth?.type !== "customer") {
    throw new AppError("Customer authentication is required.", 403);
  }
  const user = await userRepository.findById(request.auth.sub);
  if (!user || user.status !== "active") {
    throw new AppError("This customer account is not active.", 403);
  }
  request.customer = user;
  next();
}

module.exports = customerMiddleware;
