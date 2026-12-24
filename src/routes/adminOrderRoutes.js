const express = require("express");
const orderController = require("../controllers/orderController");
const invoiceController = require("../controllers/invoiceController");
const delhiveryController = require("../controllers/delhiveryController");
const delhiveryDiagnosticsController = require("../controllers/delhiveryDiagnosticsController");
const dtdcController = require("../controllers/dtdcController");

const router = express.Router();

router.get("/diagnostics/delhivery", delhiveryDiagnosticsController.listOperations);
router.get("/diagnostics/dtdc", dtdcController.listDiagnostics);
router.get("/diagnostics/dtdc/:operationId", dtdcController.getDiagnostic);
router.get("/dtdc/status", dtdcController.getStatus);
router.get(
  "/diagnostics/delhivery/:operationId",
  delhiveryDiagnosticsController.getOperation,
);
router.get("/", orderController.list);
router.post("/pickup-requests", delhiveryController.createPickupRequest);
router.get("/pickup-requests", delhiveryController.listPickupRequests);
router.patch("/pickup-requests/:pickupId/resolve", delhiveryController.resolvePickupRequest);
router.get("/:id/invoice", invoiceController.downloadAdmin);
router.get("/:id", orderController.getById);
router.patch("/:id/status", orderController.updateStatus);
router.post("/:id/shipping/serviceability", delhiveryController.checkServiceability);
router.post("/:id/shipping/shipments", delhiveryController.createShipment);
router.patch("/:id/shipping/resolve-unknown", delhiveryController.resolveUnknownShipment);
router.get("/:id/shipping/label", delhiveryController.getLabel);
router.get("/:id/shipping/label/download", delhiveryController.downloadLabel);
router.post("/:id/shipping/tracking/refresh", delhiveryController.refreshTracking);
router.post("/:id/dtdc/serviceability", dtdcController.checkServiceability);
router.post("/:id/dtdc/shipments", dtdcController.createShipment);
router.get("/:id/dtdc/label", dtdcController.getLabel);
router.get("/:id/dtdc/label/download", dtdcController.downloadLabel);
router.post("/:id/dtdc/tracking/refresh", dtdcController.refreshTracking);
router.post("/:id/dtdc/cancel", dtdcController.cancelShipment);
router.patch("/:id/dtdc/reconcile-unknown", dtdcController.reconcileUnknownBooking);
router.patch("/:id/dtdc/cancellation/reconcile", dtdcController.reconcileUnknownCancellation);
router.post("/:id/dtdc/epod", dtdcController.getEpod);
router.post("/:id/payments/:paymentId/refund", orderController.recordRefund);

module.exports = router;
