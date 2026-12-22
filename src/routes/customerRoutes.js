const express = require("express");
const validate = require("../middlewares/validateMiddleware");
const customerController = require("../controllers/customerController");
const invoiceController = require("../controllers/invoiceController");
const dtdcController = require("../controllers/dtdcController");
const returnController = require("../controllers/returnController");
const {
  customerProfileSchema,
  customerAddressSchema,
  customerAddressUpdateSchema,
} = require("../validators/customerValidators");

const router = express.Router();

router.get("/profile", customerController.getProfile);
router.patch("/profile", validate(customerProfileSchema), customerController.updateProfile);
router.get("/orders", customerController.getOwnOrders);
router.get("/orders/:id/invoice", invoiceController.downloadCustomer);
router.get("/orders/:id", customerController.getOrderById);
router.get("/orders/:id/dtdc/label", dtdcController.downloadCustomerLabel);
router.get("/returns", returnController.mine);
router.get("/returns/:id", returnController.mineById);
router.get("/addresses", customerController.getAddresses);
router.post("/addresses", validate(customerAddressSchema), customerController.createAddress);
router.patch("/addresses/:id", validate(customerAddressUpdateSchema), customerController.updateAddress);
router.delete("/addresses/:id", customerController.deleteAddress);
router.post("/checkout/quote", customerController.checkoutQuote);
router.post("/orders", customerController.createOrder);

module.exports = router;
