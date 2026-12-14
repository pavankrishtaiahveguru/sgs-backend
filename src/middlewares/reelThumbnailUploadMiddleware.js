const multer = require("multer");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const { getImageType, validateImageFile } = require("../utils/imageValidation");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.maxImageSizeMb * 1024 * 1024, files: 1 },
  fileFilter(_request, file, callback) {
    try {
      getImageType(file);
      callback(null, true);
    } catch (error) {
      callback(error);
    }
  },
}).single("thumbnail");

function reelThumbnailUpload(request, response, next) {
  upload(request, response, (error) => {
    if (error) {
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        next(new AppError(`Image size must not exceed ${env.maxImageSizeMb} MB.`, 400));
        return;
      }
      next(error);
      return;
    }
    try {
      if (request.file) validateImageFile(request.file);
      next();
    } catch (validationError) {
      next(validationError);
    }
  });
}

module.exports = reelThumbnailUpload;
