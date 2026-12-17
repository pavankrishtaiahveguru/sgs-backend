const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const productService = require("../services/productService");

const list = asyncHandler(async (_request, response) => {
  const products = await productService.listProducts();
  success(response, "Products fetched successfully.", { products });
});

const getById = asyncHandler(async (request, response) => {
  const product = await productService.getProduct(request.params.id);
  success(response, "Product fetched successfully.", { product });
});

const getPublicBySlug = asyncHandler(async (request, response) => {
  const product = await productService.getPublicProductBySlug(
    request.params.slug,
  );
  success(response, "Product fetched successfully.", { product });
});

const listPublic = asyncHandler(async (request, response) => {
  const result = await productService.listPublicProducts(
    request.validatedProductFilters,
  );
  success(response, "Products fetched successfully.", result);
});

const listPublicRelated = asyncHandler(async (request, response) => {
  const products = await productService.listPublicRelatedProducts(
    request.validatedProductId,
    request.validatedRelatedProductsQuery.limit,
  );
  success(response, "Related products fetched successfully.", { products });
});

const filterOptions = asyncHandler(async (request, response) => {
  const options = await productService.getPublicFilterOptions(
    request.validatedProductFilterScope,
  );
  success(response, "Product filters fetched successfully.", options);
});

const listFeaturedPublic = asyncHandler(async (request, response) => {
  const result = await productService.listPublicProducts({
    ...request.validatedProductFilters,
    featured: true,
  });
  success(response, "Featured products fetched successfully.", result);
});

const searchPublic = asyncHandler(async (request, response) => {
  const result = await productService.listPublicProducts(
    request.validatedProductSearch,
  );
  success(response, "Products searched successfully.", result);
});

const checkSkuAvailability = asyncHandler(async (request, response) => {
  const { sku, exclude_id: excludeId } = request.validatedSkuAvailability;
  const result = await productService.checkProductSkuAvailability(
    sku,
    excludeId,
  );
  success(response, "Product SKU availability checked successfully.", result);
});

const create = asyncHandler(async (request, response) => {
  const product = await productService.createProduct(request.body);
  success(response, "Product created successfully.", { product }, 201);
});

const update = asyncHandler(async (request, response) => {
  const product = await productService.updateProduct(
    request.params.id,
    request.body,
    request.admin.id,
  );
  success(response, "Product updated successfully.", { product });
});

const remove = asyncHandler(async (request, response) => {
  await productService.deleteProduct(request.params.id);
  success(response, "Product deleted successfully.");
});

const uploadImages = asyncHandler(async (request, response) => {
  const product = await productService.uploadImages(
    request.params.id,
    request.files,
  );
  success(response, "Product images uploaded successfully.", { product });
});

const removeImage = asyncHandler(async (request, response) => {
  const product = await productService.deleteImage(
    request.params.id,
    request.params.imageId,
  );
  success(response, "Product image deleted successfully.", { product });
});

const reorderImages = asyncHandler(async (request, response) => {
  const images = await productService.reorderImages(
    request.params.id,
    request.body.items,
  );
  success(response, "Product images reordered successfully.", { images });
});

const uploadVariantImage = asyncHandler(async (request, response) => {
  const product = await productService.uploadVariantImage(
    request.params.id,
    request.params.variantId,
    request.file,
  );
  success(response, "Variant image uploaded successfully.", { product });
});

const removeVariantImage = asyncHandler(async (request, response) => {
  const product = await productService.removeVariantImage(
    request.params.id,
    request.params.variantId,
  );
  success(response, "Variant image removed successfully.", { product });
});

const createVariant = asyncHandler(async (request, response) => {
  const variant = await productService.createVariant(
    request.params.id,
    request.body,
  );
  success(response, "Product variant created successfully.", { variant }, 201);
});

const updateVariant = asyncHandler(async (request, response) => {
  const variant = await productService.updateVariant(
    request.params.id,
    request.params.variantId,
    request.body,
  );
  success(response, "Product variant updated successfully.", { variant });
});

const removeVariant = asyncHandler(async (request, response) => {
  await productService.deleteVariant(request.params.id, request.params.variantId);
  success(response, "Product variant deleted successfully.");
});

module.exports = {
  list,
  getById,
  getPublicBySlug,
  listPublic,
  listPublicRelated,
  filterOptions,
  listFeaturedPublic,
  searchPublic,
  checkSkuAvailability,
  create,
  update,
  remove,
  uploadImages,
  removeImage,
  reorderImages,
  createVariant,
  updateVariant,
  removeVariant,
  uploadVariantImage,
  removeVariantImage,
};
