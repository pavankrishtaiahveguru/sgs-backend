const express = require("express");
const categoryController = require("../controllers/categoryController");
const singleImageUpload = require("../middlewares/singleImageUploadMiddleware");
const validate = require("../middlewares/validateMiddleware");
const {
  createCategorySchema,
  updateCategorySchema,
  categoryStatusSchema,
  categoryOrderSchema,
  categoryIdParamsSchema,
} = require("../validators/categoryValidators");

const router = express.Router();

router.get("/", categoryController.listAdmin);
router.post("/", singleImageUpload, validate(createCategorySchema), categoryController.create);
router.patch(
  "/:id/status",
  validate(categoryIdParamsSchema, "params"),
  validate(categoryStatusSchema),
  categoryController.updateStatus,
);
router.patch(
  "/:id/order",
  validate(categoryIdParamsSchema, "params"),
  validate(categoryOrderSchema),
  categoryController.updateOrder,
);
router.delete(
  "/:id/image",
  validate(categoryIdParamsSchema, "params"),
  categoryController.removeImage,
);
router.get(
  "/:id",
  validate(categoryIdParamsSchema, "params"),
  categoryController.getAdminById,
);
router.put(
  "/:id",
  singleImageUpload,
  validate(categoryIdParamsSchema, "params"),
  validate(updateCategorySchema),
  categoryController.update,
);
router.delete(
  "/:id",
  validate(categoryIdParamsSchema, "params"),
  categoryController.remove,
);

module.exports = router;
