const express = require("express");
const inventoryController = require("../controllers/inventoryController");
const validate = require("../middlewares/validateMiddleware");
const {
  inventoryAdjustSchema,
  lowStockThresholdSchema,
  inventoryVariantParamsSchema,
} = require("../validators/inventoryValidators");

const router = express.Router();

router.get("/", inventoryController.list);
router.get("/transactions", inventoryController.transactions);
router.patch("/adjust", validate(inventoryAdjustSchema), inventoryController.adjust);
router.patch(
  "/variants/:variantId/threshold",
  validate(inventoryVariantParamsSchema, "params"),
  validate(lowStockThresholdSchema),
  inventoryController.setThreshold,
);

module.exports = router;
