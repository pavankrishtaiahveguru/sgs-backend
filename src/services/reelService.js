const { randomUUID } = require("node:crypto");
const reelRepository = require("../repositories/reelRepository");
const storageService = require("./storageService");
const AppError = require("../utils/appError");

async function cleanupReelThumbnail(thumbnail, operation) {
  try {
    await storageService.deleteReelThumbnail(thumbnail);
    return true;
  } catch (error) {
    storageService.reportCleanupFailure(operation, error);
    return false;
  }
}

async function validatePosition(position, excludeId = null) {
  if (await reelRepository.positionExists(position, excludeId)) {
    throw new AppError("Reel position is already in use.", 409);
  }
}

async function listAdmin() {
  return reelRepository.getAll();
}

async function getAdmin(id) {
  const reel = await reelRepository.getById(id);
  if (!reel) throw new AppError("Reel not found.", 404);
  return reel;
}

async function createReel(data, file) {
  await validatePosition(data.position);
  if (!file) throw new AppError("Thumbnail image is required.", 400);

  const reelId = randomUUID();
  let thumbnail;
  try {
    thumbnail = await storageService.uploadReelThumbnail({ reelId, file });
  } catch (error) {
    throw error;
  }
  try {
    return await reelRepository.createReel({ ...data, thumbnail });
  } catch (error) {
    await cleanupReelThumbnail(thumbnail, "Reel creation rollback");
    throw error;
  }
}

async function updateReel(id, data, file) {
  const existing = await reelRepository.getById(id);
  if (!existing) throw new AppError("Reel not found.", 404);
  const position = data.position ?? existing.position;
  await validatePosition(position, id);

  const fields = { ...data };
  if (Object.hasOwn(fields, "reel_url")) fields.url = fields.reel_url;
  delete fields.reel_url;

  let uploadedThumbnail = null;
  let updated;
  try {
    if (file) {
      uploadedThumbnail = await storageService.uploadReelThumbnail({
        reelId: id,
        file,
      });
      fields.thumbnail = uploadedThumbnail;
    }
    updated = await reelRepository.updateReel(id, fields);
    if (!updated) throw new AppError("Reel not found.", 404);
  } catch (error) {
    if (uploadedThumbnail) {
      await cleanupReelThumbnail(uploadedThumbnail, "Reel update rollback");
    }
    throw error;
  }
  if (
    uploadedThumbnail &&
    existing.thumbnail &&
    !(await cleanupReelThumbnail(
      existing.thumbnail,
      "Previous reel thumbnail replacement",
    ))
  ) {
    throw new AppError(
      "Reel was updated, but its previous thumbnail could not be removed from storage.",
      502,
    );
  }
  return updated;
}

async function deleteReel(id) {
  const reel = await reelRepository.deleteAndReindex(id);
  if (!reel) throw new AppError("Reel not found.", 404);
  if (!(await cleanupReelThumbnail(reel.thumbnail, "Reel deletion"))) {
    throw new AppError(
      "Reel was deleted, but its thumbnail could not be removed from storage.",
      502,
    );
  }
}

async function reorderReels(items) {
  const reels = await reelRepository.reorderReels(items);
  if (!reels) throw new AppError("Reel not found.", 404);
  return reels;
}

async function listPublic() {
  return reelRepository.getPublicReels();
}

module.exports = {
  listAdmin,
  getAdmin,
  createReel,
  updateReel,
  deleteReel,
  reorderReels,
  listPublic,
};
