const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const reviewService = require("../services/reviewService");

const create = asyncHandler(async (request, response) => {
  const review = await reviewService.createReview(request.body, request.customer);
  success(
    response,
    "Review submitted successfully and is awaiting approval",
    { review },
    201,
  );
});

const createGuest = asyncHandler(async (request, response) => {
  const review = await reviewService.createGuestReview(
    request.body,
    request.get("x-guest-order-token"),
  );
  success(
    response,
    "Review submitted successfully and is awaiting approval",
    { review },
    201,
  );
});

const listPublic = asyncHandler(async (request, response) => {
  const result = await reviewService.listPublic(request.query.product_id);
  success(response, "Approved reviews fetched successfully.", result);
});

const listProduct = asyncHandler(async (request, response) => {
  const result = await reviewService.listPublic(request.params.productId);
  success(response, "Approved product reviews fetched successfully.", result);
});

const listMy = asyncHandler(async (request, response) => {
  const reviews = await reviewService.listMyReviews(request.customer.id);
  success(response, "Your reviews fetched successfully.", { reviews });
});

const listAdmin = asyncHandler(async (request, response) => {
  const reviews = await reviewService.listAdmin(request.query.status);
  success(response, "Reviews fetched successfully.", { reviews });
});

const getAdmin = asyncHandler(async (request, response) => {
  const review = await reviewService.getAdmin(request.params.id);
  success(response, "Review fetched successfully.", { review });
});

const moderate = asyncHandler(async (request, response) => {
  const review = await reviewService.moderateReview(
    request.params.id,
    request.body.status,
    request.body.admin_note,
  );
  success(response, `Review ${request.body.status.toLowerCase()} successfully.`, { review });
});

const remove = asyncHandler(async (request, response) => {
  await reviewService.deleteReview(request.params.id);
  success(response, "Review deleted successfully.");
});

module.exports = {
  create,
  createGuest,
  listPublic,
  listProduct,
  listMy,
  listAdmin,
  getAdmin,
  moderate,
  remove,
};
