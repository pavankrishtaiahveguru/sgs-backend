const express = require("express");
const maintenanceController = require("../controllers/maintenanceController");
const validate = require("../middlewares/validateMiddleware");
const { saveMaintenanceSchema } = require("../validators/maintenanceValidators");

const router = express.Router();
router.get("/", maintenanceController.getAdmin);
router.put("/", validate(saveMaintenanceSchema), maintenanceController.save);

module.exports = router;
