const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const bannerService = require("../services/bannerService");

const listAdmin = asyncHandler(async (_request, response) => {
  const banners = await bannerService.listAdmin();
  success(response, "Banners fetched successfully.", { banners });
});

const getAdmin = asyncHandler(async (request, response) => {
  const banner = await bannerService.getAdmin(request.params.id);
  success(response, "Banner fetched successfully.", { banner });
});

const create = asyncHandler(async (request, response) => {
  const banner = await bannerService.createBanner(request.body, request.files);
  success(response, "Banner created successfully.", { banner }, 201);
});

const update = asyncHandler(async (request, response) => {
  const banner = await bannerService.updateBanner(
    request.params.id,
    request.body,
    request.files,
  );
  success(response, "Banner updated successfully.", { banner });
});

const remove = asyncHandler(async (request, response) => {
  await bannerService.deleteBanner(request.params.id);
  success(response, "Banner deleted successfully.");
});

const reorder = asyncHandler(async (request, response) => {
  const banners = await bannerService.reorderBanners(request.body);
  success(response, "Banners reordered successfully.", { banners });
});

const listHome = asyncHandler(async (_request, response) => {
  const banners = await bannerService.listVisibleHome();
  success(response, "Homepage banners fetched successfully.", { banners });
});

const listCategory = asyncHandler(async (request, response) => {
  const banners = await bannerService.listVisibleCategory(
    request.params.categoryId,
  );
  success(response, "Category banners fetched successfully.", { banners });
});

module.exports = {
  listAdmin,
  getAdmin,
  create,
  update,
  remove,
  reorder,
  listHome,
  listCategory,
};
