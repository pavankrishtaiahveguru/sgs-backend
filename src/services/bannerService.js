const { randomUUID } = require("node:crypto");
const bannerRepository = require("../repositories/bannerRepository");
const storageService = require("./storageService");
const AppError = require("../utils/appError");

async function cleanupBannerImages(imageUrls, operation) {
  let successful = true;
  for (const imageUrl of imageUrls.filter(Boolean)) {
    try {
      await storageService.deleteBannerImage(imageUrl);
    } catch (error) {
      storageService.reportCleanupFailure(operation, error);
      successful = false;
    }
  }
  return successful;
}

// Active and inactive category banners count together; HOME is unaffected.
const CATEGORY_BANNER_LIMIT = 4;
const CATEGORY_LIMIT_MESSAGE = `Maximum ${CATEGORY_BANNER_LIMIT} banners are allowed for this category.`;

async function validateGroup(
  type,
  categoryId,
  position,
  excludeId = null,
  { checkCategoryCapacity = !excludeId } = {},
) {
  if (type === "HOME") {
    if (categoryId) throw new AppError("Homepage banners cannot have a category.", 400);
    if (position < 1 || position > 6) throw new AppError("Invalid banner position.", 400);
  } else {
    if (!categoryId) throw new AppError("Category ID is required for category banners.", 400);
    if (position < 1 || position > CATEGORY_BANNER_LIMIT) {
      throw new AppError("Invalid banner position.", 400);
    }
    const category = await bannerRepository.getCategory(categoryId);
    if (!category) throw new AppError("Category not found.", 404);
  }

  if (type === "HOME") {
    const count = await bannerRepository.countInGroup(type, null, excludeId);
    if (!excludeId && count >= 6) {
      throw new AppError("Homepage can have a maximum of 6 banners", 400);
    }
  } else if (checkCategoryCapacity) {
    // Fast, friendly rejection. The repository repeats this check under a
    // lock and is the authoritative one.
    const count = await bannerRepository.countInGroup(type, categoryId, excludeId);
    if (count >= CATEGORY_BANNER_LIMIT) {
      throw new AppError(CATEGORY_LIMIT_MESSAGE, 409);
    }
  }
  if (await bannerRepository.positionExists(type, type === "CATEGORY" ? categoryId : null, position, excludeId)) {
    throw new AppError("Banner position is already in use.", 409);
  }
}

async function listAdmin() {
  return bannerRepository.getAll();
}

async function getAdmin(id) {
  const banner = await bannerRepository.getById(id);
  if (!banner) throw new AppError("Banner not found.", 404);
  return banner;
}

async function createBanner(data, files) {
  await validateGroup(data.type, data.category_id, data.position);
  if (!files?.desktop_image?.[0] || !files?.mobile_image?.[0]) {
    throw new AppError("Desktop and mobile images are required.", 400);
  }

  const bannerId = randomUUID();
  const uploaded = [];
  let desktopImage;
  let mobileImage;
  try {
    desktopImage = await storageService.uploadBannerImage({
      bannerId,
      type: "desktop",
      file: files.desktop_image[0],
    });
    uploaded.push(desktopImage);
    mobileImage = await storageService.uploadBannerImage({
      bannerId,
      type: "mobile",
      file: files.mobile_image[0],
    });
    uploaded.push(mobileImage);
  } catch (error) {
    await cleanupBannerImages(uploaded, "Banner upload rollback");
    throw error;
  }

  try {
    const bannerFields = {
      ...data,
      category_id: data.type === "HOME" ? null : data.category_id,
      title: data.title || "",
      desktop_image: desktopImage,
      mobile_image: mobileImage,
    };
    return await bannerRepository.createBanner(bannerFields, {
      maxPerCategory: CATEGORY_BANNER_LIMIT,
    });
  } catch (error) {
    await cleanupBannerImages(uploaded, "Banner creation rollback");
    throw error;
  }
}

async function updateBanner(id, data, files) {
  const existing = await bannerRepository.getById(id);
  if (!existing) throw new AppError("Banner not found.", 404);
  const type = data.type ?? existing.type;
  const categoryId = type === "HOME"
    ? null
    : data.category_id !== undefined
      ? data.category_id
      : existing.category_id;
  const position = data.position ?? existing.position;
  // Capacity only matters when the banner enters a category it is not already
  // in. Editing a banner inside a full category stays allowed.
  const entersCategory =
    type === "CATEGORY" &&
    (existing.type !== "CATEGORY" || existing.category_id !== categoryId);
  await validateGroup(type, categoryId, position, id, {
    checkCategoryCapacity: entersCategory,
  });

  const fields = { ...data, type, category_id: categoryId };
  const uploaded = [];
  let updated;
  try {
    if (files?.desktop_image?.[0]) {
      fields.desktop_image = await storageService.uploadBannerImage({
        bannerId: id,
        type: "desktop",
        file: files.desktop_image[0],
      });
      uploaded.push(fields.desktop_image);
    }
    if (files?.mobile_image?.[0]) {
      fields.mobile_image = await storageService.uploadBannerImage({
        bannerId: id,
        type: "mobile",
        file: files.mobile_image[0],
      });
      uploaded.push(fields.mobile_image);
    }

    updated = await bannerRepository.updateBanner(id, fields, {
      capacityCheck: entersCategory
        ? { categoryId, max: CATEGORY_BANNER_LIMIT }
        : null,
    });
    if (!updated) throw new AppError("Banner not found.", 404);
  } catch (error) {
    await cleanupBannerImages(uploaded, "Banner update rollback");
    throw error;
  }
  const replacedImages = [
    fields.desktop_image &&
    fields.desktop_image !== existing.desktop_image &&
    existing.desktop_image,
    fields.mobile_image &&
    fields.mobile_image !== existing.mobile_image &&
    existing.mobile_image,
  ].filter(Boolean);
  if (!(await cleanupBannerImages(replacedImages, "Previous banner image replacement"))) {
    throw new AppError(
      "Banner was updated, but a previous image could not be removed from storage.",
      502,
    );
  }
  return updated;
}

async function deleteBanner(id) {
  const banner = await bannerRepository.deleteAndReindex(id);
  if (!banner) throw new AppError("Banner not found.", 404);
  if (
    !(await cleanupBannerImages(
      [banner.desktop_image, banner.mobile_image],
      "Banner deletion",
    ))
  ) {
    throw new AppError(
      "Banner was deleted, but its images could not be removed from storage.",
      502,
    );
  }
}

async function reorderBanners(data) {
  if (data.type === "HOME" && data.category_id) {
    throw new AppError("Homepage banners cannot have a category.", 400);
  }
  if (data.type === "CATEGORY" && !data.category_id) {
    throw new AppError("Category ID is required for category banners.", 400);
  }
  if (data.type === "HOME" && data.items.some((item) => item.position > 6)) {
    throw new AppError("Invalid banner position.", 400);
  }
  if (
    data.type === "CATEGORY" &&
    data.items.some((item) => item.position > CATEGORY_BANNER_LIMIT)
  ) {
    throw new AppError("Invalid banner position.", 400);
  }
  const banners = await bannerRepository.reorder(
    data.type,
    data.category_id || null,
    data.items,
  );
  if (!banners) throw new AppError("Banner not found.", 404);
  return banners;
}

async function listVisibleHome() {
  return bannerRepository.getVisibleHome();
}

async function listVisibleCategory(categoryId) {
  const category = await bannerRepository.getCategory(categoryId);
  // Inactive categories are hidden from the storefront, so their banners are
  // too. Admins manage them through the admin endpoints, which don't use this.
  if (!category || category.active === false) {
    throw new AppError("Category not found.", 404);
  }
  return bannerRepository.getVisibleCategory(categoryId);
}

module.exports = {
  CATEGORY_BANNER_LIMIT,
  listAdmin,
  getAdmin,
  createBanner,
  updateBanner,
  deleteBanner,
  reorderBanners,
  listVisibleHome,
  listVisibleCategory,
};
