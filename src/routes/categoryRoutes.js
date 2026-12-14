const express = require("express");
const categoryController = require("../controllers/categoryController");
const validate = require("../middlewares/validateMiddleware");
const {
  categoryIdParamsSchema,
  categorySlugParamsSchema,
} = require("../validators/categoryValidators");

const router = express.Router();

router.get("/", categoryController.listPublic);
router.get("/slug/:slug", validate(categorySlugParamsSchema, "params"), categoryController.getPublicBySlug);
router.get("/:id", validate(categoryIdParamsSchema, "params"), categoryController.getPublicById);

module.exports = router;
