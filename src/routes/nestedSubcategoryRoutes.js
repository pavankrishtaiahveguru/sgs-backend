const express = require("express");
const controller = require("../controllers/nestedSubcategoryController");
const validate = require("../middlewares/validateMiddleware");
const {
  publicNestedSubcategoryQuerySchema,
} = require("../validators/nestedSubcategoryValidators");

const router = express.Router();

router.get(
  "/",
  validate(publicNestedSubcategoryQuerySchema, "query"),
  controller.listPublic,
);

module.exports = router;
