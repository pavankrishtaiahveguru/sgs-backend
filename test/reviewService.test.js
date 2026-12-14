const { test } = require("node:test");
const assert = require("node:assert/strict");
const reviewRepository = require("../src/repositories/reviewRepository");
const reviewService = require("../src/services/reviewService");

const accessToken = "a".repeat(64);
const originalMethods = {
  productExists: reviewRepository.productExists,
  customerOrderContainsProduct: reviewRepository.customerOrderContainsProduct,
  guestOrderContainsProduct: reviewRepository.guestOrderContainsProduct,
  getExistingReview: reviewRepository.getExistingReview,
  createReview: reviewRepository.createReview,
  createGuestReview: reviewRepository.createGuestReview,
};

function mockRepository(overrides) {
  Object.assign(reviewRepository, overrides);
}

function restoreRepository() {
  Object.assign(reviewRepository, originalMethods);
}

test("guest review requires a valid token and eligible owned order", async () => {
  mockRepository({
    productExists: async () => true,
    guestOrderContainsProduct: async () => false,
    createGuestReview: async () => {
      throw new Error("review must not be inserted");
    },
  });

  try {
    await assert.rejects(
      reviewService.createGuestReview(
        { order_id: "order-id", product_id: "product-id" },
        accessToken,
      ),
      (error) => error.statusCode === 403,
    );
    await assert.rejects(
      reviewService.createGuestReview(
        { order_id: "order-id", product_id: "product-id" },
        "invalid",
      ),
      (error) => error.statusCode === 401,
    );
  } finally {
    restoreRepository();
  }
});

test("eligible guest review is created with the associated order and stays pending", async () => {
  let inserted;
  mockRepository({
    productExists: async () => true,
    guestOrderContainsProduct: async (_orderId, tokenHash) =>
      tokenHash.length === 64,
    createGuestReview: async (input) => {
      inserted = input;
      return { id: "review-id", status: "PENDING" };
    },
  });

  try {
    const review = await reviewService.createGuestReview(
      {
        order_id: "order-id",
        product_id: "product-id",
        rating: 5,
        title: "Lovely",
        comment: "Looks great.",
      },
      accessToken,
    );
    assert.deepEqual(inserted, {
      guestOrderId: "order-id",
      productId: "product-id",
      rating: 5,
      title: "Lovely",
      comment: "Looks great.",
    });
    assert.equal(review.status, "PENDING");
  } finally {
    restoreRepository();
  }
});

test("guest review duplicate is reported as a conflict", async () => {
  mockRepository({
    productExists: async () => true,
    guestOrderContainsProduct: async () => true,
    createGuestReview: async () => null,
  });

  try {
    await assert.rejects(
      reviewService.createGuestReview(
        { order_id: "order-id", product_id: "product-id" },
        accessToken,
      ),
      (error) => error.statusCode === 409,
    );
  } finally {
    restoreRepository();
  }
});

test("customer review requires a paid owned order containing the product", async () => {
  mockRepository({
    productExists: async () => true,
    customerOrderContainsProduct: async () => false,
    getExistingReview: async () => null,
    createReview: async () => {
      throw new Error("review must not be inserted");
    },
  });

  try {
    await assert.rejects(
      reviewService.createReview(
        {
          order_id: "order-id",
          product_id: "product-id",
        },
        { id: "customer-id" },
      ),
      (error) => error.statusCode === 403,
    );
  } finally {
    restoreRepository();
  }
});

test("eligible customer review remains linked to the customer and pending moderation", async () => {
  let inserted;
  mockRepository({
    productExists: async () => true,
    customerOrderContainsProduct: async () => true,
    getExistingReview: async () => null,
    createReview: async (input) => {
      inserted = input;
      return { id: "review-id", status: "PENDING" };
    },
  });

  try {
    const review = await reviewService.createReview(
      {
        order_id: "order-id",
        product_id: "product-id",
        rating: 4,
        title: "Good",
        comment: "Good quality.",
      },
      { id: "customer-id" },
    );
    assert.deepEqual(inserted, {
      productId: "product-id",
      userId: "customer-id",
      rating: 4,
      title: "Good",
      comment: "Good quality.",
    });
    assert.equal(review.status, "PENDING");
  } finally {
    restoreRepository();
  }
});
