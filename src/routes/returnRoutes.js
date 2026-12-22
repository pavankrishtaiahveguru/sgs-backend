const express = require("express");
const rateLimit = require("express-rate-limit");
const validate = require("../middlewares/validateMiddleware");
const controller = require("../controllers/returnController");
const v = require("../validators/returnValidators");

const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { success: false, message: "Too many lookup attempts. Please try again later.", errors: [] },
});
const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { success: false, message: "Too many requests. Please try again later.", errors: [] },
});

const router = express.Router();
router.get("/policy", controller.policy);
router.post("/lookup", lookupLimiter, validate(v.lookupSchema), controller.lookup);
router.post("/submit", lookupLimiter, validate(v.simpleSubmitSchema), controller.submitSimple);
router.get("/order", submitLimiter, controller.order);
router.get("/requests", submitLimiter, controller.requestsByToken);
router.post("/requests", submitLimiter, validate(v.submitSchema), controller.submit);

module.exports = router;
