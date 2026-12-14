const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const subcategoryService = require("../services/subcategoryService");

const list = asyncHandler(async (request, response) => {
  const subcategories = await subcategoryService.listSubcategories(
    request.query.category_id,
  );
  success(response, "Subcategories fetched successfully.", { subcategories });
});

const getById = asyncHandler(async (request, response) => {
  const subcategory = await subcategoryService.getSubcategory(request.params.id);
  success(response, "Subcategory fetched successfully.", { subcategory });
});

const create = asyncHandler(async (request, response) => {
  const subcategory = await subcategoryService.createSubcategory(
    request.body,
    request.file,
  );
  success(response, "Subcategory created successfully.", { subcategory }, 201);
});

const update = asyncHandler(async (request, response) => {
  const subcategory = await subcategoryService.updateSubcategory(
    request.params.id,
    request.body,
    request.file,
  );
  success(response, "Subcategory updated successfully.", { subcategory });
});

const remove = asyncHandler(async (request, response) => {
  await subcategoryService.deleteSubcategory(request.params.id);
  success(response, "Subcategory deleted successfully.");
});

const reorder = asyncHandler(async (request, response) => {
  const subcategories = await subcategoryService.reorderSubcategories(
    request.body.items,
  );
  success(response, "Subcategories reordered successfully.", { subcategories });
});

module.exports = { list, getById, create, update, remove, reorder };
