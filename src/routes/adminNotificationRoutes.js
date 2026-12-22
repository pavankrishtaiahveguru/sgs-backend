const express = require("express");
const rateLimit = require("express-rate-limit");
const validate = require("../middlewares/validateMiddleware");
const controller = require("../controllers/notificationController");
const v = require("../validators/notificationValidators");

const router = express.Router();
const testLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many test emails. Please try again later." },
});

router.get("/templates", controller.templates);
router.put("/templates/:key", validate(v.templateSchema), controller.updateTemplate);
router.post("/templates/:key/preview", validate(v.previewSchema), controller.preview);
router.post("/templates/:key/test", testLimiter, validate(v.testSchema), controller.sendTest);
router.get("/", validate(v.listSchema, "query"), controller.list);
router.post("/process", controller.processNow);
router.post("/:id/retry", controller.retry);

module.exports = router;
