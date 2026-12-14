const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const categoryService = require("../services/categoryService");

const listPublic = asyncHandler(async (_request, response) => {
  const categories = await categoryService.listCategories();
  success(response, "Categories fetched successfully.", { categories });
});

const getPublicById = asyncHandler(async (request, response) => {
  const category = await categoryService.getCategoryById(request.params.id);
  success(response, "Category fetched successfully.", { category });
});

const getPublicBySlug = asyncHandler(async (request, response) => {
  const category = await categoryService.getPublicCategoryBySlug(
    request.params.slug,
  );
  success(response, "Category fetched successfully.", { category });
});

const listAdmin = asyncHandler(async (_request, response) => {
  const categories = await categoryService.listCategories({ includeInactive: true });
  success(response, "Categories fetched successfully.", { categories });
});

const getAdminById = asyncHandler(async (request, response) => {
  const category = await categoryService.getCategoryById(request.params.id, {
    includeInactive: true,
  });
  success(response, "Category fetched successfully.", { category });
});

const create = asyncHandler(async (request, response) => {
  const category = await categoryService.createCategory(request.body, request.file);
  success(response, "Category created successfully.", { category }, 201);
});

const update = asyncHandler(async (request, response) => {
  const category = await categoryService.updateCategory(
    request.params.id,
    request.body,
    request.file,
  );
  success(response, "Category updated successfully.", { category });
});

const remove = asyncHandler(async (request, response) => {
  await categoryService.deleteCategory(request.params.id);
  success(response, "Category deleted successfully.");
});

const updateStatus = asyncHandler(async (request, response) => {
  const category = await categoryService.updateCategoryStatus(
    request.params.id,
    request.body.active,
  );
  success(response, "Category status updated successfully.", { category });
});

const updateOrder = asyncHandler(async (request, response) => {
  const category = await categoryService.updateCategoryOrder(
    request.params.id,
    request.body.display_order,
  );
  success(response, "Category order updated successfully.", { category });
});

const removeImage = asyncHandler(async (request, response) => {
  const category = await categoryService.deleteCategoryImage(request.params.id);
  success(response, "Category image removed successfully.", { category });
});

module.exports = {
  listPublic,
  getPublicById,
  getPublicBySlug,
  listAdmin,
  getAdminById,
  create,
  update,
  remove,
  updateStatus,
  updateOrder,
  removeImage,
};
