const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const reelService = require("../services/reelService");

const listAdmin = asyncHandler(async (_request, response) => {
  const reels = await reelService.listAdmin();
  success(response, "Instagram reels fetched successfully.", { reels });
});

const getAdmin = asyncHandler(async (request, response) => {
  const reel = await reelService.getAdmin(request.params.id);
  success(response, "Instagram reel fetched successfully.", { reel });
});

const create = asyncHandler(async (request, response) => {
  const reel = await reelService.createReel(
    request.body,
    request.thumbnailFile,
    request.videoFile,
  );
  success(response, "Instagram reel created successfully.", { reel }, 201);
});

const update = asyncHandler(async (request, response) => {
  const reel = await reelService.updateReel(
    request.params.id,
    request.body,
    request.thumbnailFile,
    request.videoFile,
  );
  success(response, "Instagram reel updated successfully.", { reel });
});

const remove = asyncHandler(async (request, response) => {
  await reelService.deleteReel(request.params.id);
  success(response, "Instagram reel deleted successfully.");
});

const reorder = asyncHandler(async (request, response) => {
  const reels = await reelService.reorderReels(request.body.items);
  success(response, "Instagram reels reordered successfully.", { reels });
});

const listPublic = asyncHandler(async (_request, response) => {
  const reels = await reelService.listPublic();
  success(response, "Instagram reels fetched successfully.", { reels });
});

module.exports = {
  listAdmin,
  getAdmin,
  create,
  update,
  remove,
  reorder,
  listPublic,
};
