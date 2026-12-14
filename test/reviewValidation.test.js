const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  submitReviewSchema,
  submitGuestReviewSchema,
  moderationSchema,
  reviewFilterSchema,
} = require("../src/validators/reviewValidators");

const productId = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";
const orderId = "9706a49f-239c-43ca-b8e9-3ee61c9f4f4e";

test("validates customer review submission fields", () => {
  const parsed = submitReviewSchema.parse({
    order_id: orderId,
    product_id: productId,
    rating: "5",
    title: " Beautiful collection ",
    comment: " Really loved the quality and design. ",
  });
  assert.equal(parsed.rating, 5);
  assert.equal(parsed.title, "Beautiful collection");
  assert.equal(parsed.comment, "Really loved the quality and design.");

  assert.equal(submitReviewSchema.safeParse({
    order_id: orderId,
    product_id: productId,
    rating: 6,
    title: "Title",
    comment: "Comment",
  }).success, false);
  assert.equal(submitReviewSchema.safeParse({
    product_id: productId,
    rating: 5,
    title: "Title",
    comment: "Comment",
  }).success, false);
  assert.equal(submitGuestReviewSchema.safeParse({
    order_id: "not-an-order",
    product_id: productId,
    rating: 5,
    title: "Title",
    comment: "Comment",
  }).success, false);
});

test("only accepts supported moderation statuses", () => {
  assert.deepEqual(moderationSchema.parse({ status: "APPROVED" }), {
    status: "APPROVED",
  });
  assert.equal(moderationSchema.safeParse({ status: "ACTIVE" }).success, false);
  assert.equal(reviewFilterSchema.safeParse({ status: "PENDING" }).success, true);
  assert.equal(reviewFilterSchema.safeParse({ status: "pending" }).success, false);
});
