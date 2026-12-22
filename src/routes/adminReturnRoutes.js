const express = require("express");
const validate = require("../middlewares/validateMiddleware");
const controller = require("../controllers/returnController");
const v = require("../validators/returnValidators");

const router = express.Router();
router.get("/", validate(v.listSchema, "query"), controller.adminList);
router.get("/policy", controller.adminPolicy);
router.post("/policy", validate(v.policySchema), controller.savePolicy);
router.get("/:id", controller.adminDetail);
router.post("/:id/approve", validate(v.noteSchema), controller.approve);
router.post("/:id/reject", validate(v.rejectSchema), controller.reject);
router.post("/:id/shipment", validate(v.shipmentSchema), controller.arrangeShipment);
router.patch("/:id/shipment", validate(v.shipmentUpdateSchema), controller.updateShipment);
router.post("/:id/receive", validate(v.noteSchema), controller.confirmReceipt);
router.post("/:id/inspection", validate(v.inspectSchema), controller.inspect);
router.post("/:id/replacement", controller.replacement);
router.post("/:id/replacement/sync", controller.syncReplacement);
router.post("/:id/replacement/dispatch-failed", validate(v.noteSchema), controller.dispatchFailed);
router.post("/:id/replacement/retry-dispatch", validate(v.noteSchema), controller.retryDispatch);
router.post("/:id/pickup-failed", validate(v.noteSchema), controller.pickupFailed);
router.post("/:id/complete-exchange", controller.completeExchange);
router.post("/:id/refund", validate(v.refundSchema), controller.refund);
router.post("/:id/refund/reconcile", controller.reconcile);
router.post("/:id/close", validate(v.noteSchema), controller.close);

module.exports = router;
