const express = require("express");
const reviewController = require("../controllers/reviewController");
const validate = require("../middlewares/validateMiddleware");
const {
  moderationSchema,
  reviewIdParamsSchema,
  reviewFilterSchema,
} = require("../validators/reviewValidators");

const router = express.Router();

router.get("/", validate(reviewFilterSchema, "query"), reviewController.listAdmin);
router.get(
  "/:id",
  validate(reviewIdParamsSchema, "params"),
  reviewController.getAdmin,
);
router.patch(
  "/:id/status",
  validate(reviewIdParamsSchema, "params"),
  validate(moderationSchema),
  reviewController.moderate,
);
router.delete(
  "/:id",
  validate(reviewIdParamsSchema, "params"),
  reviewController.remove,
);

module.exports = router;
