const path = require("node:path");
const { env } = require("../config/env");
const AppError = require("./appError");

const MIME_BY_EXTENSION = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

const MAX_VIDEO_SIZE_BYTES = env.maxVideoSizeMb * 1024 * 1024;

function getVideoType(file) {
  const filename = String(file.originalname || "").split(/[\\/]/).pop();
  const extension = path.extname(filename).toLowerCase();
  const expectedMime = MIME_BY_EXTENSION[extension];

  if (!expectedMime || file.mimetype !== expectedMime) {
    throw new AppError("Only MP4 and WebM videos are allowed.", 400);
  }
  if (Number.isFinite(file.size) && file.size > MAX_VIDEO_SIZE_BYTES) {
    throw new AppError(`Video size must not exceed ${env.maxVideoSizeMb} MB.`, 400);
  }
  return { extension, mimeType: expectedMime };
}

function validateVideoFile(file) {
  const videoType = getVideoType(file);
  const buffer = file.buffer;
  // MP4: an ISO base media "ftyp" box follows the 4-byte size. WebM: EBML header.
  const isMp4 = buffer?.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp";
  const isWebm =
    buffer?.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3;
  const validContent =
    (videoType.mimeType === "video/mp4" && isMp4) ||
    (videoType.mimeType === "video/webm" && isWebm);
  if (!validContent) {
    throw new AppError("Video content does not match its file type.", 400);
  }
  return videoType;
}

module.exports = { MAX_VIDEO_SIZE_BYTES, getVideoType, validateVideoFile };
