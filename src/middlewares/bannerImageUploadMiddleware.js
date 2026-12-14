const multer = require("multer");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const { getImageType, validateImageFile } = require("../utils/imageValidation");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.maxImageSizeMb * 1024 * 1024, files: 2 },
  fileFilter(_request, file, callback) {
    try {
      getImageType(file);
      callback(null, true);
    } catch (error) {
      callback(error);
    }
  },
}).fields([
  { name: "desktop_image", maxCount: 1 },
  { name: "mobile_image", maxCount: 1 },
]);

function bannerImageUpload(request, response, next) {
  upload(request, response, (error) => {
    if (error) {
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        next(new AppError(`Image size must not exceed ${env.maxImageSizeMb} MB.`, 400));
        return;
      }
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_COUNT") {
        next(new AppError("A banner accepts only desktop and mobile images.", 400));
        return;
      }
      next(error);
      return;
    }
    try {
      for (const file of [
        ...(request.files?.desktop_image || []),
        ...(request.files?.mobile_image || []),
      ]) {
        validateImageFile(file);
      }
      next();
    } catch (validationError) {
      next(validationError);
    }
  });
}

module.exports = bannerImageUpload;
