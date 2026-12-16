const express = require("express");
const noticeController = require("../controllers/noticeController");

const router = express.Router();

router.use((_request, response, next) => {
  response.set("Cache-Control", "no-store");
  next();
});
router.get("/active", noticeController.getActive);

module.exports = router;
