const express = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const customerMiddleware = require("../middlewares/customerMiddleware");
const reviewController = require("../controllers/reviewController");
const validate = require("../middlewares/validateMiddleware");
const {
  submitReviewSchema,
  submitGuestReviewSchema,
  reviewProductParamsSchema,
} = require("../validators/reviewValidators");
const { guestReviewLimiter } = require("../middlewares/guestRateLimitMiddleware");

const router = express.Router();

router.get("/", reviewController.listPublic);
router.get(
  "/products/:productId",
  validate(reviewProductParamsSchema, "params"),
  reviewController.listProduct,
);
router.post(
  "/guest",
  guestReviewLimiter,
  validate(submitGuestReviewSchema),
  reviewController.createGuest,
);
router.post(
  "/",
  authMiddleware,
  customerMiddleware,
  validate(submitReviewSchema),
  reviewController.create,
);
router.get(
  "/my",
  authMiddleware,
  customerMiddleware,
  reviewController.listMy,
);

module.exports = router;
