const { test } = require("node:test");
const assert = require("node:assert/strict");
const subcategoryRepository = require("../src/repositories/subcategoryRepository");
const storageService = require("../src/services/storageService");
const subcategoryService = require("../src/services/subcategoryService");

const existing = {
  id: "10000000-0000-4000-8000-000000000001",
  category_id: "62ea2b1f-e2de-428c-88bd-50d7de3cf16a",
  name: "Temple Jewellery",
  slug: "temple-jewellery",
  image: "/uploads/subcategories/temple-jewellery/current.png",
};

function mockUpdateDependencies(t) {
  const originalMethods = {
    getSubcategoryById: subcategoryRepository.getSubcategoryById,
    categoryExists: subcategoryRepository.categoryExists,
    findDuplicateName: subcategoryRepository.findDuplicateName,
    findDuplicateSlug: subcategoryRepository.findDuplicateSlug,
    updateSubcategory: subcategoryRepository.updateSubcategory,
    deleteSubcategoryImage: storageService.deleteSubcategoryImage,
  };
  const deletedImages = [];

  subcategoryRepository.getSubcategoryById = async () => existing;
  subcategoryRepository.categoryExists = async () => true;
  subcategoryRepository.findDuplicateName = async () => null;
  subcategoryRepository.findDuplicateSlug = async () => null;
  subcategoryRepository.updateSubcategory = async (id, fields) => ({
    ...existing,
    ...fields,
    id,
  });
  storageService.deleteSubcategoryImage = async (image) => {
    deletedImages.push(image);
  };

  t.after(() => {
    Object.assign(subcategoryRepository, {
      getSubcategoryById: originalMethods.getSubcategoryById,
      categoryExists: originalMethods.categoryExists,
      findDuplicateName: originalMethods.findDuplicateName,
      findDuplicateSlug: originalMethods.findDuplicateSlug,
      updateSubcategory: originalMethods.updateSubcategory,
    });
    storageService.deleteSubcategoryImage =
      originalMethods.deleteSubcategoryImage;
  });

  return deletedImages;
}

test("clearing a subcategory image removes its previous stored file", async (t) => {
  const deletedImages = mockUpdateDependencies(t);

  const result = await subcategoryService.updateSubcategory(
    existing.id,
    { image: "" },
    null,
  );

  assert.equal(result.image, null);
  assert.deepEqual(deletedImages, [existing.image]);
});

test("an omitted subcategory image remains intact without storage cleanup", async (t) => {
  const deletedImages = mockUpdateDependencies(t);

  const result = await subcategoryService.updateSubcategory(
    existing.id,
    { name: existing.name },
    null,
  );

  assert.equal(result.image, existing.image);
  assert.deepEqual(deletedImages, []);
});
