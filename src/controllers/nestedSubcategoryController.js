const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const nestedSubcategoryService = require("../services/nestedSubcategoryService");

const list = asyncHandler(async (request, response) => {
  const nested_subcategories =
    await nestedSubcategoryService.listNestedSubcategories(request.query);
  success(response, "Nested subcategories fetched successfully.", {
    nested_subcategories,
  });
});

const listPublic = asyncHandler(async (request, response) => {
  const nested_subcategories =
    await nestedSubcategoryService.listPublicNestedSubcategories(request.query);
  success(response, "Nested subcategories fetched successfully.", {
    nested_subcategories,
  });
});

const getById = asyncHandler(async (request, response) => {
  const nested_subcategory =
    await nestedSubcategoryService.getNestedSubcategory(request.params.id);
  success(response, "Nested subcategory fetched successfully.", {
    nested_subcategory,
  });
});

const create = asyncHandler(async (request, response) => {
  const nested_subcategory =
    await nestedSubcategoryService.createNestedSubcategory(
      request.body,
      request.file,
    );
  success(
    response,
    "Nested subcategory created successfully.",
    { nested_subcategory },
    201,
  );
});

const update = asyncHandler(async (request, response) => {
  const nested_subcategory =
    await nestedSubcategoryService.updateNestedSubcategory(
      request.params.id,
      request.body,
      request.file,
    );
  success(response, "Nested subcategory updated successfully.", {
    nested_subcategory,
  });
});

const remove = asyncHandler(async (request, response) => {
  await nestedSubcategoryService.deleteNestedSubcategory(request.params.id);
  success(response, "Nested subcategory deleted successfully.");
});

const reorder = asyncHandler(async (request, response) => {
  const nested_subcategories =
    await nestedSubcategoryService.reorderNestedSubcategories(
      request.body.items,
    );
  success(response, "Nested subcategories reordered successfully.", {
    nested_subcategories,
  });
});

module.exports = { list, listPublic, getById, create, update, remove, reorder };
