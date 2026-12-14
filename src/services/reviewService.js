const reviewRepository = require("../repositories/reviewRepository");
const AppError = require("../utils/appError");
const guestOrderTokenHash = require("../utils/guestOrderTokenHash");

async function createReview(data, customer) {
  if (!(await reviewRepository.productExists(data.product_id))) {
    throw new AppError("Product not found.", 404);
  }
  if (
    !(await reviewRepository.customerOrderContainsProduct(
      data.order_id,
      customer.id,
      data.product_id,
    ))
  ) {
    throw new AppError(
      "A paid order containing this product is required to submit a review.",
      403,
    );
  }
  const existing = await reviewRepository.getExistingReview(
    data.product_id,
    customer.id,
  );
  if (existing) {
    throw new AppError("You have already submitted a review for this product.", 409);
  }
  const review = await reviewRepository.createReview({
    productId: data.product_id,
    userId: customer.id,
    rating: data.rating,
    title: data.title,
    comment: data.comment,
  });
  if (!review) {
    throw new AppError("You have already submitted a review for this product.", 409);
  }
  return review;
}

async function createGuestReview(data, accessToken) {
  const tokenHash = guestOrderTokenHash(accessToken);
  if (!(await reviewRepository.productExists(data.product_id))) {
    throw new AppError("Product not found.", 404);
  }
  const eligibleOrder = await reviewRepository.guestOrderContainsProduct(
    data.order_id,
    tokenHash,
    data.product_id,
  );
  if (!eligibleOrder) {
    throw new AppError(
      "A verified guest order containing this product is required to submit a review.",
      403,
    );
  }
  const review = await reviewRepository.createGuestReview({
    guestOrderId: data.order_id,
    productId: data.product_id,
    rating: data.rating,
    title: data.title,
    comment: data.comment,
  });
  if (!review) {
    throw new AppError("A review has already been submitted for this product and order.", 409);
  }
  return review;
}

async function listPublic(productId = null) {
  const [reviews, summary] = await Promise.all([
    reviewRepository.getPublicReviews(productId),
    reviewRepository.getPublicSummary(productId),
  ]);
  return { reviews, summary };
}

async function listMyReviews(customerId) {
  return reviewRepository.getMyReviews(customerId);
}

async function listAdmin(status) {
  return reviewRepository.getAdminReviews(status);
}

async function getAdmin(id) {
  const review = await reviewRepository.getAdminReviewById(id);
  if (!review) throw new AppError("Review not found.", 404);
  return review;
}

async function moderateReview(id, status, adminNote) {
  const existing = await reviewRepository.getAdminReviewById(id);
  if (!existing) throw new AppError("Review not found.", 404);
  return reviewRepository.moderateReview(id, status, adminNote);
}

async function deleteReview(id) {
  const deleted = await reviewRepository.deleteReview(id);
  if (!deleted) throw new AppError("Review not found.", 404);
}

module.exports = {
  createReview,
  createGuestReview,
  listPublic,
  listMyReviews,
  listAdmin,
  getAdmin,
  moderateReview,
  deleteReview,
};
