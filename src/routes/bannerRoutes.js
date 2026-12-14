const express = require("express");
const bannerController = require("../controllers/bannerController");
const validate = require("../middlewares/validateMiddleware");
const { categoryIdParamsSchema } = require("../validators/bannerValidators");

const router = express.Router();

router.get("/home", bannerController.listHome);
router.get(
  "/category/:categoryId",
  validate(categoryIdParamsSchema, "params"),
  bannerController.listCategory,
);

module.exports = router;
