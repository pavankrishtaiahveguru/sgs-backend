const express = require("express");
const controller = require("../controllers/nestedSubcategoryController");
const singleImageUpload = require("../middlewares/singleImageUploadMiddleware");
const validate = require("../middlewares/validateMiddleware");
const {
  createNestedSubcategorySchema,
  updateNestedSubcategorySchema,
  nestedSubcategoryIdParamsSchema,
  nestedSubcategoryQuerySchema,
  reorderNestedSubcategoriesSchema,
} = require("../validators/nestedSubcategoryValidators");

const router = express.Router();

router.get("/", validate(nestedSubcategoryQuerySchema, "query"), controller.list);
router.post(
  "/",
  singleImageUpload,
  validate(createNestedSubcategorySchema),
  controller.create,
);
router.patch(
  "/reorder",
  validate(reorderNestedSubcategoriesSchema),
  controller.reorder,
);
router.get(
  "/:id",
  validate(nestedSubcategoryIdParamsSchema, "params"),
  controller.getById,
);
router.put(
  "/:id",
  validate(nestedSubcategoryIdParamsSchema, "params"),
  singleImageUpload,
  validate(updateNestedSubcategorySchema),
  controller.update,
);
router.delete(
  "/:id",
  validate(nestedSubcategoryIdParamsSchema, "params"),
  controller.remove,
);

module.exports = router;
