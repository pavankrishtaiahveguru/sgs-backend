const express = require("express");
const customerController = require("../controllers/customerController");
const validate = require("../middlewares/validateMiddleware");
const {
  customerIdParamsSchema,
  customerStatusSchema,
  customerListQuerySchema,
} = require("../validators/customerValidators");

const router = express.Router();

router.get("/", validate(customerListQuerySchema, "query"), customerController.list);
router.get(
  "/:id",
  validate(customerIdParamsSchema, "params"),
  customerController.getById,
);
router.get(
  "/:id/orders",
  validate(customerIdParamsSchema, "params"),
  customerController.getOrders,
);
router.patch(
  "/:id/status",
  validate(customerIdParamsSchema, "params"),
  validate(customerStatusSchema),
  customerController.updateStatus,
);

module.exports = router;
