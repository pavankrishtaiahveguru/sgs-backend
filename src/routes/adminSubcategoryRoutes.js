const express = require("express");
const subcategoryController = require("../controllers/subcategoryController");
const singleImageUpload = require("../middlewares/singleImageUploadMiddleware");
const validate = require("../middlewares/validateMiddleware");
const {
  createSubcategorySchema,
  updateSubcategorySchema,
  subcategoryIdParamsSchema,
  subcategoryQuerySchema,
  reorderSubcategoriesSchema,
} = require("../validators/subcategoryValidators");

const router = express.Router();

router.get("/", validate(subcategoryQuerySchema, "query"), subcategoryController.list);
router.post(
  "/",
  singleImageUpload,
  validate(createSubcategorySchema),
  subcategoryController.create,
);
router.patch(
  "/reorder",
  validate(reorderSubcategoriesSchema),
  subcategoryController.reorder,
);
router.get(
  "/:id",
  validate(subcategoryIdParamsSchema, "params"),
  subcategoryController.getById,
);
router.put(
  "/:id",
  validate(subcategoryIdParamsSchema, "params"),
  singleImageUpload,
  validate(updateSubcategorySchema),
  subcategoryController.update,
);
router.delete(
  "/:id",
  validate(subcategoryIdParamsSchema, "params"),
  subcategoryController.remove,
);

module.exports = router;
