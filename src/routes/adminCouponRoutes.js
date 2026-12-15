const express = require("express");
const validate = require("../middlewares/validateMiddleware");
const couponController = require("../controllers/couponController");
const {
  createCouponSchema,
  updateCouponSchema,
  couponIdParamsSchema,
  couponStatusSchema,
} = require("../validators/couponValidators");

const router = express.Router();

router.get("/", couponController.list);
router.post("/", validate(createCouponSchema), couponController.create);
router.get("/:id", validate(couponIdParamsSchema, "params"), couponController.get);
router.put("/:id", validate(couponIdParamsSchema, "params"), validate(updateCouponSchema), couponController.update);
router.patch("/:id/status", validate(couponIdParamsSchema, "params"), validate(couponStatusSchema), couponController.setStatus);
router.delete("/:id", validate(couponIdParamsSchema, "params"), couponController.remove);

module.exports = router;
