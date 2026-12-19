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

// Runs after the record has changed, so any remaining match is another reel.
async function cleanupReelVideo(videoUrl, operation) {
  if (!videoUrl) return true;
  try {
    if (await reelRepository.isVideoReferenced(videoUrl)) return true;
    await storageService.deleteReelVideo(videoUrl);
    return true;
  } catch (error) {
    storageService.reportCleanupFailure(operation, error);
    return false;
  }
}

async function createReel(data, file, videoFile) {
  await validatePosition(data.position);
  if (!videoFile) throw new AppError("Reel video is required.", 400);

  const reelId = randomUUID();
  let thumbnail = null;
  let videoUrl = null;
  try {
    videoUrl = await storageService.uploadReelVideo({ reelId, file: videoFile });
    if (file) {
      thumbnail = await storageService.uploadReelThumbnail({ reelId, file });
    }
    return await reelRepository.createReel({ ...data, thumbnail, video_url: videoUrl });
  } catch (error) {
    if (thumbnail) await cleanupReelThumbnail(thumbnail, "Reel creation rollback");
    await cleanupReelVideo(videoUrl, "Reel creation rollback");
    throw error;
  }
}

async function updateReel(id, data, file, videoFile) {
  const existing = await reelRepository.getById(id);
  if (!existing) throw new AppError("Reel not found.", 404);
  const position = data.position ?? existing.position;
  await validatePosition(position, id);

  const fields = { ...data };
  if (Object.hasOwn(fields, "reel_url")) fields.url = fields.reel_url;
  delete fields.reel_url;

  let uploadedThumbnail = null;
  let uploadedVideo = null;
  let updated;
  try {
    if (file) {
      uploadedThumbnail = await storageService.uploadReelThumbnail({
        reelId: id,
        file,
      });
      fields.thumbnail = uploadedThumbnail;
    }
    if (videoFile) {
      uploadedVideo = await storageService.uploadReelVideo({ reelId: id, file: videoFile });
      fields.video_url = uploadedVideo;
    }
    updated = await reelRepository.updateReel(id, fields);
    if (!updated) throw new AppError("Reel not found.", 404);
  } catch (error) {
    if (uploadedThumbnail) {
      await cleanupReelThumbnail(uploadedThumbnail, "Reel update rollback");
    }
    await cleanupReelVideo(uploadedVideo, "Reel update rollback");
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
  if (
    uploadedVideo &&
    !(await cleanupReelVideo(existing.video_url, "Previous reel video replacement"))
  ) {
    throw new AppError(
      "Reel was updated, but its previous video could not be removed from storage.",
      502,
    );
  }
  return updated;
}

async function deleteReel(id) {
  const reel = await reelRepository.deleteAndReindex(id);
  if (!reel) throw new AppError("Reel not found.", 404);
  const thumbnailRemoved = await cleanupReelThumbnail(reel.thumbnail, "Reel deletion");
  const videoRemoved = await cleanupReelVideo(reel.video_url, "Reel deletion");
  if (!thumbnailRemoved || !videoRemoved) {
    throw new AppError(
      "Reel was deleted, but its media could not be removed from storage.",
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
