const { randomUUID } = require("node:crypto");
const subcategoryRepository = require("../repositories/subcategoryRepository");
const storageService = require("./storageService");
const AppError = require("../utils/appError");
const normalizeSlug = require("../utils/slug");

async function requireCategory(categoryId) {
  if (!(await subcategoryRepository.categoryExists(categoryId))) {
    throw new AppError("Category not found.", 404);
  }
}

async function requireUniqueSubcategory(categoryId, name, slug, excludeId = null) {
  const duplicateName = await subcategoryRepository.findDuplicateName(
    categoryId,
    name,
    excludeId,
  );
  const duplicateSlug = await subcategoryRepository.findDuplicateSlug(
    categoryId,
    slug,
    excludeId,
  );
  if (duplicateName || duplicateSlug) {
    throw new AppError("Subcategory already exists in this category.", 409);
  }
}

function getSubcategoryFields(data, existing = null) {
  const name = data.name ?? existing?.name;
  const category_id = data.category_id ?? existing?.category_id;
  const slugSource =
    data.slug !== undefined
      ? data.slug || name
      : data.name && data.name !== existing?.name
        ? data.name
        : existing?.slug || name;
  const slug = normalizeSlug(slugSource);

  if (!slug) {
    throw new AppError("A valid subcategory name or slug is required.", 400);
  }

  return {
    category_id,
    name,
    slug,
    description:
      data.description === undefined
        ? existing?.description ?? null
        : data.description?.trim() || null,
    image:
      data.image === undefined
        ? existing?.image ?? null
        : data.image?.trim() || null,
    display_order: data.display_order ?? existing?.display_order ?? 0,
    active: data.active ?? existing?.active ?? true,
  };
}

function handleDuplicateConstraint(error) {
  if (
    error.code === "23505" &&
    (error.constraint === "subcategories_category_id_slug_key" ||
      error.constraint === "subcategories_category_lower_name_unique_idx")
  ) {
    throw new AppError("Subcategory already exists in this category.", 409);
  }
  throw error;
}

async function cleanupUploadedImage(imageUrl, action) {
  try {
    await storageService.deleteSubcategoryImage(imageUrl);
  } catch (error) {
    console.error(`Subcategory image cleanup failed after ${action}.`, {
      errorCode: error.code || "FILESYSTEM_FAILURE",
    });
  }
}

async function listSubcategories(categoryId) {
  return subcategoryRepository.getAllSubcategories(categoryId);
}

async function getSubcategory(id) {
  const subcategory = await subcategoryRepository.getSubcategoryById(id);
  if (!subcategory) throw new AppError("Subcategory not found.", 404);
  return subcategory;
}

async function createSubcategory(data, file) {
  const id = randomUUID();
  let uploadedImage = null;
  const fields = getSubcategoryFields(data);
  await requireCategory(fields.category_id);
  await requireUniqueSubcategory(fields.category_id, fields.name, fields.slug);
  try {
    if (file) {
      uploadedImage = await storageService.uploadSubcategoryImage({
        subcategoryId: id,
        file,
      });
    }
    return await subcategoryRepository.createSubcategory({
      id,
      ...fields,
      image: uploadedImage ?? fields.image,
    });
  } catch (error) {
    if (uploadedImage) await cleanupUploadedImage(uploadedImage, "create");
    handleDuplicateConstraint(error);
  }
}

async function updateSubcategory(id, data, file) {
  const existing = await subcategoryRepository.getSubcategoryById(id);
  if (!existing) throw new AppError("Subcategory not found.", 404);

  let uploadedImage = null;
  const fields = getSubcategoryFields(data, existing);
  const shouldRemoveExistingImage =
    !file && data.image !== undefined && !fields.image;
  await requireCategory(fields.category_id);
  if (
    fields.category_id !== existing.category_id &&
    (await subcategoryRepository.countProductsForSubcategory(id)) > 0
  ) {
    throw new AppError(
      "Cannot change the parent category while products are associated with this subcategory.",
      409,
    );
  }
  await requireUniqueSubcategory(
    fields.category_id,
    fields.name,
    fields.slug,
    id,
  );

  let updated;
  try {
    if (file) {
      uploadedImage = await storageService.uploadSubcategoryImage({
        subcategoryId: id,
        file,
      });
    }
    updated = await subcategoryRepository.updateSubcategory(id, {
      ...fields,
      image: uploadedImage ?? fields.image,
    });
    if (!updated) throw new AppError("Subcategory not found.", 404);
  } catch (error) {
    if (uploadedImage) await cleanupUploadedImage(uploadedImage, "update");
    handleDuplicateConstraint(error);
  }

  if ((uploadedImage || shouldRemoveExistingImage) && existing.image) {
    try {
      await storageService.deleteSubcategoryImage(existing.image);
    } catch (error) {
      console.error("Previous subcategory image cleanup failed after update.", {
        errorCode: error.code || "FILESYSTEM_FAILURE",
      });
      throw new AppError(
        "Subcategory was updated, but its previous image could not be removed.",
        502,
      );
    }
  }
  return updated;
}

async function deleteSubcategory(id) {
  const existing = await subcategoryRepository.getSubcategoryById(id);
  if (!existing) throw new AppError("Subcategory not found.", 404);

  let deleted;
  try {
    deleted = await subcategoryRepository.deleteSubcategoryIfUnused(id);
  } catch (error) {
    // nested_subcategories.subcategory_id is ON DELETE RESTRICT.
    if (error.code === "23503") {
      throw new AppError(
        "Cannot delete this subcategory because it still has nested subcategories. Delete or move them first.",
        409,
      );
    }
    throw error;
  }
  if (!deleted) {
    const productCount =
      await subcategoryRepository.countProductsForSubcategory(id);
    if (productCount > 0) {
      throw new AppError(
        "Cannot delete this subcategory because products are associated with it.",
        409,
      );
    }
    throw new AppError("Subcategory not found.", 404);
  }
  try {
    await storageService.deleteSubcategoryImage(existing.image);
  } catch (error) {
    console.error("Subcategory image cleanup failed after delete.", {
      errorCode: error.code || "FILESYSTEM_FAILURE",
    });
    throw new AppError(
      "Subcategory was deleted, but its image could not be removed from storage.",
      502,
    );
  }
}

async function reorderSubcategories(items) {
  const subcategories = await subcategoryRepository.reorderSubcategories(items);
  if (!subcategories) throw new AppError("Subcategory not found.", 404);
  return subcategories;
}

module.exports = {
  listSubcategories,
  getSubcategory,
  createSubcategory,
  updateSubcategory,
  deleteSubcategory,
  reorderSubcategories,
};
