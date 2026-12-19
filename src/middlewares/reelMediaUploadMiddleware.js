const multer = require("multer");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const { getImageType, validateImageFile } = require("../utils/imageValidation");
const { getVideoType, validateVideoFile } = require("../utils/videoValidation");

// Multer's size limit is global, so it is set to the larger (video) limit and the
// per-type limits are enforced right after parsing.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.maxVideoSizeMb * 1024 * 1024, files: 2 },
  fileFilter(_request, file, callback) {
    try {
      if (file.fieldname === "video") getVideoType(file);
      else if (file.fieldname === "thumbnail") getImageType(file);
      else throw new AppError("Unexpected upload field.", 400);
      callback(null, true);
    } catch (error) {
      callback(error);
    }
  },
}).fields([
  { name: "thumbnail", maxCount: 1 },
  { name: "video", maxCount: 1 },
]);

// Multer errors are caused by the request, so they are reported as 400 rather
// than falling through to a 500.
function toUploadError(error) {
  if (!(error instanceof multer.MulterError)) return error;
  if (error.code === "LIMIT_FILE_SIZE") {
    const [label, limit] =
      error.field === "thumbnail"
        ? ["Thumbnail", env.maxImageSizeMb]
        : ["Video", env.maxVideoSizeMb];
    return new AppError(`${label} size must not exceed ${limit} MB.`, 400);
  }
  if (error.code === "LIMIT_UNEXPECTED_FILE" || error.code === "LIMIT_FILE_COUNT") {
    return new AppError(
      "Unexpected file upload. Send at most one 'video' and one 'thumbnail' file.",
      400,
    );
  }
  return new AppError("The upload could not be processed.", 400);
}

function reelMediaUpload(request, response, next) {
  upload(request, response, (error) => {
    if (error) {
      next(toUploadError(error));
      return;
    }
    try {
      const thumbnail = request.files?.thumbnail?.[0];
      const video = request.files?.video?.[0];
      if (thumbnail) validateImageFile(thumbnail);
      if (video) validateVideoFile(video);
      request.thumbnailFile = thumbnail;
      request.videoFile = video;
      next();
    } catch (validationError) {
      next(validationError);
    }
  });
}

module.exports = reelMediaUpload;
