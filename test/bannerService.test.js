const { test } = require("node:test");
const assert = require("node:assert/strict");
const bannerRepository = require("../src/repositories/bannerRepository");
const storageService = require("../src/services/storageService");
const bannerService = require("../src/services/bannerService");

test("banner edits without replacement files preserve images and replacements clean up old files", async () => {
  const bannerId = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";
  const existing = {
    id: bannerId,
    type: "HOME",
    category_id: null,
    position: 1,
    active: true,
    desktop_image: "/uploads/banners/banner/desktop.png",
    mobile_image: "/uploads/banners/banner/mobile.png",
  };
  const originalMethods = {
    getById: bannerRepository.getById,
    countInGroup: bannerRepository.countInGroup,
    positionExists: bannerRepository.positionExists,
    updateBanner: bannerRepository.updateBanner,
    uploadBannerImage: storageService.uploadBannerImage,
    deleteBannerImage: storageService.deleteBannerImage,
  };
  const deletedImages = [];
  let updatedFields;

  bannerRepository.getById = async () => existing;
  bannerRepository.countInGroup = async () => 1;
  bannerRepository.positionExists = async () => false;
  bannerRepository.updateBanner = async (_id, fields) => {
    updatedFields = fields;
    return { ...existing, ...fields };
  };
  storageService.uploadBannerImage = async () =>
    "/uploads/banners/banner/new-desktop.png";
  storageService.deleteBannerImage = async (image) => {
    deletedImages.push(image);
  };

  try {
    const unchanged = await bannerService.updateBanner(bannerId, { active: false });
    assert.equal(unchanged.desktop_image, existing.desktop_image);
    assert.equal(unchanged.mobile_image, existing.mobile_image);
    assert.equal(Object.hasOwn(updatedFields, "cta_text"), false);
    assert.equal(Object.hasOwn(updatedFields, "cta_url"), false);
    assert.equal(Object.hasOwn(updatedFields, "desktop_image"), false);
    assert.equal(Object.hasOwn(updatedFields, "mobile_image"), false);
    assert.deepEqual(deletedImages, []);

    const replaced = await bannerService.updateBanner(
      bannerId,
      { active: true },
      { desktop_image: [{ buffer: Buffer.from("image") }] },
    );
    assert.equal(replaced.desktop_image, "/uploads/banners/banner/new-desktop.png");
    assert.equal(replaced.mobile_image, existing.mobile_image);
    assert.deepEqual(deletedImages, [existing.desktop_image]);
  } finally {
    Object.assign(bannerRepository, {
      getById: originalMethods.getById,
      countInGroup: originalMethods.countInGroup,
      positionExists: originalMethods.positionExists,
      updateBanner: originalMethods.updateBanner,
    });
    Object.assign(storageService, {
      uploadBannerImage: originalMethods.uploadBannerImage,
      deleteBannerImage: originalMethods.deleteBannerImage,
    });
  }
});

test("category banner CRUD does not require CTA configuration", async () => {
  const categoryId = "10000000-0000-4000-8000-000000000001";
  const bannerId = "10000000-0000-4000-8000-000000000002";
  const existing = {
    id: bannerId,
    type: "CATEGORY",
    category_id: categoryId,
    position: 1,
    active: true,
    desktop_image: "/uploads/banners/banner/desktop.png",
    mobile_image: "/uploads/banners/banner/mobile.png",
  };
  const originalMethods = {
    getById: bannerRepository.getById,
    getCategory: bannerRepository.getCategory,
    countInGroup: bannerRepository.countInGroup,
    positionExists: bannerRepository.positionExists,
    createBanner: bannerRepository.createBanner,
    updateBanner: bannerRepository.updateBanner,
    uploadBannerImage: storageService.uploadBannerImage,
    deleteBannerImage: storageService.deleteBannerImage,
  };
  let createdFields;
  let updatedFields;

  bannerRepository.getById = async () => existing;
  bannerRepository.getCategory = async (id) =>
    id === categoryId ? { id, name: "Test Category", active: true } : null;
  bannerRepository.countInGroup = async (_type, _id, excludeId) => excludeId ? 1 : 0;
  bannerRepository.positionExists = async () => false;
  bannerRepository.createBanner = async (fields) => {
    createdFields = fields;
    return { ...fields, id: bannerId };
  };
  bannerRepository.updateBanner = async (_id, fields) => {
    updatedFields = fields;
    return { ...existing, ...fields };
  };
  storageService.uploadBannerImage = async ({ type }) =>
    `/uploads/banners/banner/${type}.png`;
  storageService.deleteBannerImage = async () => {};

  try {
    await bannerService.createBanner(
      {
        type: "CATEGORY",
        category_id: categoryId,
        position: 1,
        title: "Test Banner",
      },
      {
        desktop_image: [{ buffer: Buffer.from("desktop") }],
        mobile_image: [{ buffer: Buffer.from("mobile") }],
      },
    );
    assert.equal(Object.hasOwn(createdFields, "cta_text"), false);
    assert.equal(Object.hasOwn(createdFields, "cta_url"), false);

    const updated = await bannerService.updateBanner(bannerId, {
      description: "Updated without CTA configuration",
    });
    assert.equal(Object.hasOwn(updatedFields, "cta_text"), false);
    assert.equal(Object.hasOwn(updatedFields, "cta_url"), false);
    assert.equal(updated.description, "Updated without CTA configuration");
  } finally {
    Object.assign(bannerRepository, {
      getById: originalMethods.getById,
      getCategory: originalMethods.getCategory,
      countInGroup: originalMethods.countInGroup,
      positionExists: originalMethods.positionExists,
      createBanner: originalMethods.createBanner,
      updateBanner: originalMethods.updateBanner,
    });
    Object.assign(storageService, {
      uploadBannerImage: originalMethods.uploadBannerImage,
      deleteBannerImage: originalMethods.deleteBannerImage,
    });
  }
});
