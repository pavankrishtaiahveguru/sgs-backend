const { randomUUID } = require("node:crypto");
const categoryRepository = require("../repositories/categoryRepository");
const subcategoryRepository = require("../repositories/subcategoryRepository");
const nestedSubcategoryRepository = require("../repositories/nestedSubcategoryRepository");
const storageService = require("./storageService");
const AppError = require("../utils/appError");
const normalizeSlug = require("../utils/slug");

function normalizedDescription(description) {
  return description?.trim() || null;
}

async function requireUniqueSlug(slug, excludeId = null) {
  const category = await categoryRepository.getCategoryBySlug(slug, { excludeId });
  if (category) throw new AppError("Category slug must be unique.", 409);
}

async function cleanupUploadedImage(imageUrl) {
  if (!imageUrl) return;
  await storageService.deleteCategoryImage(imageUrl);
}

function categoryFields(data, existing, image) {
  return {
    name: data.name ?? existing?.name,
    slug: data.slug ?? existing?.slug,
    description:
      data.description === undefined
        ? existing?.description ?? null
        : normalizedDescription(data.description),
    image: image === undefined ? existing?.image ?? null : image,
    display_order: data.display_order ?? existing?.display_order ?? 0,
    active: data.active ?? existing?.active ?? true,
  };
}

async function listCategories({ includeInactive = false } = {}) {
  return includeInactive
    ? categoryRepository.getAllCategories()
    : categoryRepository.getActiveCategories();
}

async function getCategoryById(id, { includeInactive = false } = {}) {
  const category = await categoryRepository.getCategoryById(id, {
    activeOnly: !includeInactive,
  });
  if (!category) throw new AppError("Category not found.", 404);
  return category;
}

async function getCategoryBySlug(slug, { includeInactive = false } = {}) {
  const category = await categoryRepository.getCategoryBySlug(slug, {
    activeOnly: !includeInactive,
  });
  if (!category) throw new AppError("Category not found.", 404);
  return category;
}

async function getPublicCategoryBySlug(slug) {
  const category = await getCategoryBySlug(slug);
  const [subcategories, nestedSubcategories] = await Promise.all([
    subcategoryRepository.getActiveSubcategoriesByCategoryId(category.id),
    nestedSubcategoryRepository.getActiveNestedSubcategories({
      categoryId: category.id,
    }),
  ]);
  // Additive: each subcategory gains `nested_subcategories` (possibly empty).
  const nestedBySubcategory = new Map();
  for (const nested of nestedSubcategories) {
    const group = nestedBySubcategory.get(nested.subcategory_id) || [];
    group.push(nested);
    nestedBySubcategory.set(nested.subcategory_id, group);
  }
  category.subcategories = subcategories.map((subcategory) => ({
    ...subcategory,
    nested_subcategories: nestedBySubcategory.get(subcategory.id) || [],
  }));
  return category;
}

async function createCategory(data, file) {
  const id = randomUUID();
  const slug = normalizeSlug(data.slug || data.name);
  if (!slug) throw new AppError("A valid category name or slug is required.", 400);
  await requireUniqueSlug(slug);

  let uploadedImage = null;
  try {
    if (file) uploadedImage = await storageService.uploadCategoryImage({ categoryId: id, file });
    return await categoryRepository.createCategory({
      id,
      ...categoryFields({ ...data, slug }, null, uploadedImage),
    });
  } catch (error) {
    if (uploadedImage) {
      try {
        await cleanupUploadedImage(uploadedImage);
      } catch (cleanupError) {
        storageService.reportCleanupFailure("Category creation rollback", cleanupError);
        throw new AppError(
          "Category creation failed and the uploaded image could not be cleaned up.",
          502,
        );
      }
    }
    throw error;
  }
}

async function updateCategory(id, data, file) {
  const existing = await categoryRepository.getCategoryById(id);
  if (!existing) throw new AppError("Category not found.", 404);
  if (!Object.keys(data).length && !file) {
    throw new AppError("Provide category fields or an image to update.", 400);
  }

  const slugSource =
    data.slug !== undefined
      ? data.slug || data.name || existing.slug
      : data.name && data.name !== existing.name
        ? data.name
        : existing.slug;
  const slug = normalizeSlug(slugSource);
  if (!slug) throw new AppError("A valid category name or slug is required.", 400);
  await requireUniqueSlug(slug, id);

  let uploadedImage = null;
  try {
    if (file) uploadedImage = await storageService.uploadCategoryImage({ categoryId: id, file });
    const updated = await categoryRepository.updateCategory(
      id,
      categoryFields({ ...data, slug }, existing, uploadedImage ?? undefined),
    );
    if (!updated) {
      if (uploadedImage) await cleanupUploadedImage(uploadedImage);
      throw new AppError("Category not found.", 404);
    }

    if (uploadedImage && existing.image) {
      try {
        await cleanupUploadedImage(existing.image);
      } catch (cleanupError) {
        storageService.reportCleanupFailure("Previous category image replacement", cleanupError);
        throw new AppError("Category was updated, but its previous image could not be removed.", 502);
      }
    }
    return updated;
  } catch (error) {
    if (uploadedImage && error.statusCode !== 502) {
      try {
        await cleanupUploadedImage(uploadedImage);
      } catch (cleanupError) {
        storageService.reportCleanupFailure("Category update rollback", cleanupError);
        throw new AppError(
          "Category update failed and the uploaded image could not be cleaned up.",
          502,
        );
      }
    }
    throw error;
  }
}

async function updateCategoryStatus(id, active) {
  const category = await categoryRepository.updateCategoryStatus(id, active);
  if (!category) throw new AppError("Category not found.", 404);
  return category;
}

async function updateCategoryOrder(id, displayOrder) {
  const category = await categoryRepository.updateCategoryOrder(id, displayOrder);
  if (!category) throw new AppError("Category not found.", 404);
  return category;
}

async function deleteCategoryImage(id) {
  const existing = await categoryRepository.getCategoryById(id);
  if (!existing) throw new AppError("Category not found.", 404);
  if (!existing.image) return existing;

  const updated = await categoryRepository.updateCategory(id, {
    ...existing,
    image: null,
  });
  if (!updated) throw new AppError("Category not found.", 404);

  try {
    await cleanupUploadedImage(existing.image);
  } catch (cleanupError) {
    storageService.reportCleanupFailure("Category image deletion", cleanupError);
    throw new AppError("Category image was removed from the record, but storage cleanup failed.", 502);
  }
  return updated;
}

async function deleteCategory(id) {
  const existing = await categoryRepository.getCategoryById(id);
  if (!existing) throw new AppError("Category not found.", 404);

  const deleted = await categoryRepository.deleteCategoryIfUnused(id);
  if (!deleted) {
    const counts = await categoryRepository.getCategoryUsageCounts(id);
    if (counts && (counts.products_count > 0 || counts.subcategories_count > 0)) {
      throw new AppError(
        "Cannot delete this category because it contains related products or subcategories.",
        409,
      );
    }
    throw new AppError("Category not found.", 404);
  }

  try {
    await cleanupUploadedImage(deleted.image);
  } catch (cleanupError) {
    storageService.reportCleanupFailure("Category deletion", cleanupError);
    throw new AppError("Category was deleted, but its image could not be removed from storage.", 502);
  }
}

module.exports = {
  listCategories,
  getCategoryById,
  getCategoryBySlug,
  getPublicCategoryBySlug,
  createCategory,
  updateCategory,
  updateCategoryStatus,
  updateCategoryOrder,
  deleteCategoryImage,
  deleteCategory,
};
