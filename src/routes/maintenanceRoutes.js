const express = require("express");
const maintenanceController = require("../controllers/maintenanceController");

// Public and read-only: only the customer-safe view of the settings.
const router = express.Router();
router.get("/", maintenanceController.getPublic);

module.exports = router;
