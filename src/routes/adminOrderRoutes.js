const express = require("express");
const orderController = require("../controllers/orderController");
const invoiceController = require("../controllers/invoiceController");
const delhiveryController = require("../controllers/delhiveryController");
const delhiveryDiagnosticsController = require("../controllers/delhiveryDiagnosticsController");

const router = express.Router();

router.get("/diagnostics/delhivery", delhiveryDiagnosticsController.listOperations);
router.get(
  "/diagnostics/delhivery/:operationId",
  delhiveryDiagnosticsController.getOperation,
);
router.get("/", orderController.list);
router.post("/pickup-requests", delhiveryController.createPickupRequest);
router.get("/:id/invoice", invoiceController.downloadAdmin);
router.get("/:id", orderController.getById);
router.patch("/:id/status", orderController.updateStatus);
router.post("/:id/shipping/serviceability", delhiveryController.checkServiceability);
router.post("/:id/shipping/shipments", delhiveryController.createShipment);
router.patch("/:id/shipping/resolve-unknown", delhiveryController.resolveUnknownShipment);
router.get("/:id/shipping/label", delhiveryController.getLabel);
router.post("/:id/shipping/tracking/refresh", delhiveryController.refreshTracking);
router.post("/:id/payments/:paymentId/refund", orderController.recordRefund);

module.exports = router;
