const express = require("express");
const noticeController = require("../controllers/noticeController");
const validate = require("../middlewares/validateMiddleware");
const {
  saveNoticeSchema,
  noticeStatusSchema,
} = require("../validators/noticeValidators");

const router = express.Router();

router.get("/", noticeController.getAdmin);
router.put("/", validate(saveNoticeSchema), noticeController.save);
router.patch(
  "/status",
  validate(noticeStatusSchema),
  noticeController.updateStatus,
);

module.exports = router;
