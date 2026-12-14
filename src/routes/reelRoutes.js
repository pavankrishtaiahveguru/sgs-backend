const express = require("express");
const reelController = require("../controllers/reelController");

const router = express.Router();

router.get("/", reelController.listPublic);

module.exports = router;
