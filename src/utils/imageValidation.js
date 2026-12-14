const path = require("node:path");
const { env } = require("../config/env");
const AppError = require("./appError");

const MIME_BY_EXTENSION = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const MAX_IMAGE_SIZE_BYTES = env.maxImageSizeMb * 1024 * 1024;

function getImageType(file) {
  const filename = String(file.originalname || "").split(/[\\/]/).pop();
  const extension = path.extname(filename).toLowerCase();
  const expectedMime = MIME_BY_EXTENSION[extension];

  if (!expectedMime || file.mimetype !== expectedMime) {
    throw new AppError("Only JPG, JPEG, PNG and WEBP images are allowed.", 400);
  }
  if (Number.isFinite(file.size) && file.size > MAX_IMAGE_SIZE_BYTES) {
    throw new AppError(`Image size must not exceed ${env.maxImageSizeMb} MB.`, 400);
  }

  return { extension, mimeType: expectedMime };
}

function validateImageFile(file) {
  const imageType = getImageType(file);
  const buffer = file.buffer;
  const isJpeg = buffer?.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng =
    buffer?.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp =
    buffer?.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP";
  const validContent =
    (imageType.mimeType === "image/jpeg" && isJpeg) ||
    (imageType.mimeType === "image/png" && isPng) ||
    (imageType.mimeType === "image/webp" && isWebp);

  if (!validContent) {
    throw new AppError("Image content does not match its file type.", 400);
  }

  return imageType;
}

module.exports = {
  MAX_IMAGE_SIZE_BYTES,
  getImageType,
  validateImageFile,
};
