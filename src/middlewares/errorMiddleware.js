const { ZodError } = require("zod");
const { failure } = require("../utils/apiResponse");
const AppError = require("../utils/appError");

function notFound(request, _response, next) {
  next(new AppError(`Route ${request.method} ${request.path} was not found.`, 404));
}

function errorHandler(error, _request, response, _next) {
  if (response.headersSent) return;

  if (error instanceof ZodError) {
    const errors = error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    }));
    failure(response, "Invalid request.", 400, errors);
    return;
  }

  if (error instanceof AppError) {
    failure(response, error.message, error.statusCode, error.errors);
    return;
  }

  if (error.code === "23505") {
    failure(response, "A record with the provided unique value already exists.", 409);
    return;
  }
  if (error.code === "23503") {
    failure(response, "The requested record is in use or does not exist.", 409);
    return;
  }

  console.error("Unhandled API error.", error.message);
  failure(response, "An unexpected server error occurred.", 500);
}

module.exports = { notFound, errorHandler };
