const express = require("express");
const rateLimit = require("express-rate-limit");
const controller = require("../controllers/trackOrderController");
const validate = require("../middlewares/validateMiddleware");
const AppError = require("../utils/appError");
const { trackRequestSchema, trackVerifySchema } = require("../validators/trackOrderValidators");

const limiter = (limit, message) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { success: false, message, errors: [] },
  });

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.post("/request-otp", limiter(5, "Too many code requests. Please try again later."), validate(trackRequestSchema), controller.requestCode);
router.post("/verify-otp", limiter(10, "Too many attempts. Please try again later."), validate(trackVerifySchema), controller.verifyCode);
router.post("/end", controller.end);
router.get(
  "/orders/:id",
  limiter(60, "Too many tracking requests. Please try again later."),
  (request, _response, next) => {
    // Same answer as any other order the caller may not see.
    next(UUID.test(request.params.id) ? undefined : new AppError("Verify your order to view its tracking details.", 401));
  },
  controller.getOrder,
);

module.exports = router;
