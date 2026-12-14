const express = require("express");
const productController = require("../controllers/productController");
const {
  productSearchQuerySchema,
  publicProductListQuerySchema,
  productFilterScopeQuerySchema,
  relatedProductsQuerySchema,
  productIdParamsSchema,
} = require("../validators/productValidators");

const router = express.Router();

function validateProductListQuery(schema, requestKey) {
  return (request, _response, next) => {
    const result = schema.safeParse(request.query);
    if (!result.success) {
      next(result.error);
      return;
    }
    request[requestKey] = result.data;
    next();
  };
}

function validateProductParams(schema, requestKey) {
  return (request, _response, next) => {
    const result = schema.safeParse(request.params);
    if (!result.success) {
      next(result.error);
      return;
    }
    request[requestKey] = result.data.id;
    next();
  };
}

router.use((_request, response, next) => {
  response.set("Cache-Control", "no-store");
  next();
});

router.get(
  "/featured",
  validateProductListQuery(
    publicProductListQuerySchema,
    "validatedProductFilters",
  ),
  productController.listFeaturedPublic,
);
router.get(
  "/filters",
  validateProductListQuery(
    productFilterScopeQuerySchema,
    "validatedProductFilterScope",
  ),
  productController.filterOptions,
);
router.get(
  "/related/:id",
  validateProductParams(productIdParamsSchema, "validatedProductId"),
  validateProductListQuery(
    relatedProductsQuerySchema,
    "validatedRelatedProductsQuery",
  ),
  productController.listPublicRelated,
);
router.get(
  "/search",
  validateProductListQuery(productSearchQuerySchema, "validatedProductSearch"),
  productController.searchPublic,
);
router.get(
  "/",
  validateProductListQuery(
    publicProductListQuerySchema,
    "validatedProductFilters",
  ),
  productController.listPublic,
);
router.get("/slug/:slug", productController.getPublicBySlug);

module.exports = router;
