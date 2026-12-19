const express = require("express");
const reelController = require("../controllers/reelController");
const validate = require("../middlewares/validateMiddleware");
const reelMediaUpload = require("../middlewares/reelMediaUploadMiddleware");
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
  reelMediaUpload,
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
  reelMediaUpload,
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
