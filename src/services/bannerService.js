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

async function validateGroup(type, categoryId, position, excludeId = null) {
  if (type === "HOME") {
    if (categoryId) throw new AppError("Homepage banners cannot have a category.", 400);
    if (position < 1 || position > 6) throw new AppError("Invalid banner position.", 400);
  } else {
    if (!categoryId) throw new AppError("Category ID is required for category banners.", 400);
    if (position < 1 || position > 3) throw new AppError("Invalid banner position.", 400);
    const category = await bannerRepository.getCategory(categoryId);
    if (!category) throw new AppError("Category not found.", 404);
  }

  const count = await bannerRepository.countInGroup(type, type === "CATEGORY" ? categoryId : null, excludeId);
  const limit = type === "HOME" ? 6 : 3;
  if (!excludeId && count >= limit) {
    throw new AppError(
      type === "HOME"
        ? "Homepage can have a maximum of 6 banners"
        : "A category can have a maximum of 3 banners",
      400,
    );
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
    return await bannerRepository.createBanner(bannerFields);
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
  await validateGroup(type, categoryId, position, id);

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

    updated = await bannerRepository.updateBanner(id, fields);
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
  if (data.type === "CATEGORY" && data.items.some((item) => item.position > 3)) {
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
  if (!category) throw new AppError("Category not found.", 404);
  return bannerRepository.getVisibleCategory(categoryId);
}

module.exports = {
  listAdmin,
  getAdmin,
  createBanner,
  updateBanner,
  deleteBanner,
  reorderBanners,
  listVisibleHome,
  listVisibleCategory,
};
