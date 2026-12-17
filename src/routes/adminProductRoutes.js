const express = require("express");
const productController = require("../controllers/productController");
const validate = require("../middlewares/validateMiddleware");
const productImageUpload = require("../middlewares/productImageUploadMiddleware");
const singleImageUpload = require("../middlewares/singleImageUploadMiddleware");
const {
  createProductSchema,
  updateProductSchema,
  variantSchema,
  productIdParamsSchema,
  productImageParamsSchema,
  variantIdParamsSchema,
  imageReorderSchema,
  skuAvailabilityQuerySchema,
} = require("../validators/productValidators");

const router = express.Router();

router.get("/", productController.list);
router.get(
  "/sku-availability",
  (request, _response, next) => {
    const result = skuAvailabilityQuerySchema.safeParse(request.query);
    if (!result.success) {
      next(result.error);
      return;
    }
    request.validatedSkuAvailability = result.data;
    next();
  },
  productController.checkSkuAvailability,
);
router.post("/", validate(createProductSchema), productController.create);
router.get("/:id", validate(productIdParamsSchema, "params"), productController.getById);
router.put("/:id", validate(productIdParamsSchema, "params"), validate(updateProductSchema), productController.update);
router.delete("/:id", validate(productIdParamsSchema, "params"), productController.remove);

router.post(
  "/:id/images",
  validate(productIdParamsSchema, "params"),
  productImageUpload,
  productController.uploadImages,
);
router.patch(
  "/:id/images/reorder",
  validate(productIdParamsSchema, "params"),
  validate(imageReorderSchema),
  productController.reorderImages,
);
router.delete(
  "/:id/images/:imageId",
  validate(productImageParamsSchema, "params"),
  productController.removeImage,
);

router.post(
  "/:id/variants",
  validate(productIdParamsSchema, "params"),
  validate(variantSchema),
  productController.createVariant,
);
router.put(
  "/:id/variants/:variantId",
  validate(variantIdParamsSchema, "params"),
  validate(variantSchema.partial()),
  productController.updateVariant,
);
router.delete(
  "/:id/variants/:variantId",
  validate(variantIdParamsSchema, "params"),
  productController.removeVariant,
);
router.post(
  "/:id/variants/:variantId/image",
  validate(variantIdParamsSchema, "params"),
  singleImageUpload,
  productController.uploadVariantImage,
);
router.delete(
  "/:id/variants/:variantId/image",
  validate(variantIdParamsSchema, "params"),
  productController.removeVariantImage,
);

module.exports = router;
