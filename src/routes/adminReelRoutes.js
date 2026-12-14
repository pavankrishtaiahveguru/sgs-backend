const express = require("express");
const reelController = require("../controllers/reelController");
const validate = require("../middlewares/validateMiddleware");
const reelThumbnailUpload = require("../middlewares/reelThumbnailUploadMiddleware");
const {
  createReelSchema,
  updateReelSchema,
  reelIdParamsSchema,
  reorderReelsSchema,
} = require("../validators/reelValidators");

const router = express.Router();

router.get("/", reelController.listAdmin);
router.patch(
  "/reorder",
  validate(reorderReelsSchema),
  reelController.reorder,
);
router.post(
  "/",
  reelThumbnailUpload,
  validate(createReelSchema),
  reelController.create,
);
router.get(
  "/:id",
  validate(reelIdParamsSchema, "params"),
  reelController.getAdmin,
);
router.put(
  "/:id",
  reelThumbnailUpload,
  validate(reelIdParamsSchema, "params"),
  validate(updateReelSchema),
  reelController.update,
);
router.delete(
  "/:id",
  validate(reelIdParamsSchema, "params"),
  reelController.remove,
);

module.exports = router;
