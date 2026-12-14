const express = require("express");
const adminAuthController = require("../controllers/adminAuthController");
const authMiddleware = require("../middlewares/authMiddleware");
const adminMiddleware = require("../middlewares/adminMiddleware");
const validate = require("../middlewares/validateMiddleware");
const { authLimiter } = require("../middlewares/rateLimitMiddleware");
const { adminLoginSchema } = require("../validators/authValidators");

const router = express.Router();

router.post("/login", authLimiter, validate(adminLoginSchema), adminAuthController.login);
router.post("/logout", adminAuthController.logout);
router.get("/me", authMiddleware, adminMiddleware, adminAuthController.me);

module.exports = router;
