const { randomUUID } = require("node:crypto");
const nestedRepository = require("../repositories/nestedSubcategoryRepository");
const storageService = require("./storageService");
const AppError = require("../utils/appError");
const normalizeSlug = require("../utils/slug");

const DUPLICATE_MESSAGE =
  "A nested subcategory with this name or slug already exists under this subcategory.";

async function requireSubcategory(subcategoryId) {
  const parent = await nestedRepository.getSubcategoryParent(subcategoryId);
  if (!parent) throw new AppError("Subcategory not found.", 404);
  return parent;
}

async function requireUniqueNested(subcategoryId, name, slug, excludeId = null) {
  const [duplicateName, duplicateSlug] = await Promise.all([
    nestedRepository.findDuplicateName(subcategoryId, name, excludeId),
    nestedRepository.findDuplicateSlug(subcategoryId, slug, excludeId),
  ]);
  if (duplicateName || duplicateSlug) throw new AppError(DUPLICATE_MESSAGE, 409);
}

function getNestedFields(data, existing = null) {
  const name = data.name ?? existing?.name;
  const subcategory_id = data.subcategory_id ?? existing?.subcategory_id;
  const slugSource =
    data.slug !== undefined
      ? data.slug || name
      : data.name && data.name !== existing?.name
        ? data.name
        : existing?.slug || name;
  const slug = normalizeSlug(slugSource);
  if (!slug) {
    throw new AppError(
      "A valid nested subcategory name or slug is required.",
      400,
    );
  }
  return {
    subcategory_id,
    name,
    slug,
    description:
      data.description === undefined
        ? (existing?.description ?? null)
        : data.description?.trim() || null,
    image:
      data.image === undefined
        ? (existing?.image ?? null)
        : data.image?.trim() || null,
    display_order: data.display_order ?? existing?.display_order ?? 0,
    active: data.active ?? existing?.active ?? true,
  };
}

function handleDuplicateConstraint(error) {
  if (
    error.code === "23505" &&
    (error.constraint === "nested_subcategories_subcategory_id_slug_key" ||
      error.constraint ===
        "nested_subcategories_subcategory_lower_name_unique_idx")
  ) {
    throw new AppError(DUPLICATE_MESSAGE, 409);
  }
  throw error;
}

async function cleanupUploadedImage(imageUrl, action) {
  try {
    await storageService.deleteNestedSubcategoryImage(imageUrl);
  } catch (error) {
    console.error(`Nested subcategory image cleanup failed after ${action}.`, {
      errorCode: error.code || "FILESYSTEM_FAILURE",
    });
  }
}

async function listNestedSubcategories(filters = {}) {
  return nestedRepository.getAllNestedSubcategories({
    categoryId: filters.category_id || null,
    subcategoryId: filters.subcategory_id || null,
  });
}

async function listPublicNestedSubcategories(filters = {}) {
  return nestedRepository.getActiveNestedSubcategories({
    categoryId: filters.category_id || null,
    subcategoryId: filters.subcategory_id || null,
  });
}

async function getNestedSubcategory(id) {
  const nested = await nestedRepository.getNestedSubcategoryById(id);
  if (!nested) throw new AppError("Nested subcategory not found.", 404);
  return nested;
}

async function createNestedSubcategory(data, file) {
  const id = randomUUID();
  const fields = getNestedFields(data);
  await requireSubcategory(fields.subcategory_id);
  await requireUniqueNested(fields.subcategory_id, fields.name, fields.slug);

  let uploadedImage = null;
  try {
    if (file) {
      uploadedImage = await storageService.uploadNestedSubcategoryImage({
        nestedSubcategoryId: id,
        file,
      });
    }
    return await nestedRepository.createNestedSubcategory({
      id,
      ...fields,
      image: uploadedImage ?? fields.image,
    });
  } catch (error) {
    if (uploadedImage) await cleanupUploadedImage(uploadedImage, "create");
    handleDuplicateConstraint(error);
  }
}

async function updateNestedSubcategory(id, data, file) {
  const existing = await nestedRepository.getNestedSubcategoryById(id);
  if (!existing) throw new AppError("Nested subcategory not found.", 404);

  const fields = getNestedFields(data, existing);
  const shouldRemoveExistingImage =
    !file && data.image !== undefined && !fields.image;
  await requireSubcategory(fields.subcategory_id);
  if (
    fields.subcategory_id !== existing.subcategory_id &&
    (await nestedRepository.countProductsForNestedSubcategory(id)) > 0
  ) {
    throw new AppError(
      "Cannot move this nested subcategory to another subcategory while products are assigned to it. Reassign those products first.",
      409,
    );
  }
  await requireUniqueNested(fields.subcategory_id, fields.name, fields.slug, id);

  let uploadedImage = null;
  let updated;
  try {
    if (file) {
      uploadedImage = await storageService.uploadNestedSubcategoryImage({
        nestedSubcategoryId: id,
        file,
      });
    }
    updated = await nestedRepository.updateNestedSubcategory(id, {
      ...fields,
      image: uploadedImage ?? fields.image,
    });
    if (!updated) throw new AppError("Nested subcategory not found.", 404);
  } catch (error) {
    if (uploadedImage) await cleanupUploadedImage(uploadedImage, "update");
    // Moving to another parent while a product sneaks in concurrently is caught
    // by the composite foreign key on products.
    if (error.code === "23503") {
      throw new AppError(
        "Cannot move this nested subcategory while products are assigned to it.",
        409,
      );
    }
    handleDuplicateConstraint(error);
  }

  if ((uploadedImage || shouldRemoveExistingImage) && existing.image) {
    try {
      await storageService.deleteNestedSubcategoryImage(existing.image);
    } catch (error) {
      console.error(
        "Previous nested subcategory image cleanup failed after update.",
        { errorCode: error.code || "FILESYSTEM_FAILURE" },
      );
      throw new AppError(
        "Nested subcategory was updated, but its previous image could not be removed.",
        502,
      );
    }
  }
  return updated;
}

async function deleteNestedSubcategory(id) {
  const existing = await nestedRepository.getNestedSubcategoryById(id);
  if (!existing) throw new AppError("Nested subcategory not found.", 404);

  const deleted = await nestedRepository.deleteNestedSubcategoryIfUnused(id);
  if (!deleted) {
    const productCount =
      await nestedRepository.countProductsForNestedSubcategory(id);
    if (productCount > 0) {
      throw new AppError(
        `Cannot delete this nested subcategory because ${productCount} product${
          productCount === 1 ? " is" : "s are"
        } assigned to it. Reassign those products first.`,
        409,
      );
    }
    throw new AppError("Nested subcategory not found.", 404);
  }
  try {
    await storageService.deleteNestedSubcategoryImage(existing.image);
  } catch (error) {
    console.error("Nested subcategory image cleanup failed after delete.", {
      errorCode: error.code || "FILESYSTEM_FAILURE",
    });
    throw new AppError(
      "Nested subcategory was deleted, but its image could not be removed from storage.",
      502,
    );
  }
}

async function reorderNestedSubcategories(items) {
  const rows = await nestedRepository.reorderNestedSubcategories(items);
  if (!rows) throw new AppError("Nested subcategory not found.", 404);
  return rows;
}

module.exports = {
  listNestedSubcategories,
  listPublicNestedSubcategories,
  getNestedSubcategory,
  createNestedSubcategory,
  updateNestedSubcategory,
  deleteNestedSubcategory,
  reorderNestedSubcategories,
};
