const express = require("express");
const bannerController = require("../controllers/bannerController");
const validate = require("../middlewares/validateMiddleware");
const bannerImageUpload = require("../middlewares/bannerImageUploadMiddleware");
const {
  createBannerSchema,
  updateBannerSchema,
  bannerIdParamsSchema,
  reorderBannerSchema,
} = require("../validators/bannerValidators");

const router = express.Router();

router.get("/", bannerController.listAdmin);
router.patch(
  "/reorder",
  validate(reorderBannerSchema),
  bannerController.reorder,
);
router.post(
  "/",
  bannerImageUpload,
  validate(createBannerSchema),
  bannerController.create,
);
router.get(
  "/:id",
  validate(bannerIdParamsSchema, "params"),
  bannerController.getAdmin,
);
router.put(
  "/:id",
  bannerImageUpload,
  validate(bannerIdParamsSchema, "params"),
  validate(updateBannerSchema),
  bannerController.update,
);
router.delete(
  "/:id",
  validate(bannerIdParamsSchema, "params"),
  bannerController.remove,
);

module.exports = router;
