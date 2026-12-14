const multer = require("multer");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const { getImageType, validateImageFile } = require("../utils/imageValidation");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.maxImageSizeMb * 1024 * 1024, files: 5 },
  fileFilter(_request, file, callback) {
    try {
      getImageType(file);
      callback(null, true);
    } catch (error) {
      callback(error);
    }
  },
}).array("images", 5);

function productImageUpload(request, response, next) {
  upload(request, response, (error) => {
    if (error) {
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        next(new AppError(`Image size must not exceed ${env.maxImageSizeMb} MB.`, 400));
        return;
      }
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_COUNT") {
        next(new AppError("A product can have a maximum of 5 images", 400));
        return;
      }
      next(error);
      return;
    }
    try {
      for (const file of request.files || []) validateImageFile(file);
      next();
    } catch (validationError) {
      next(validationError);
    }
  });
}

module.exports = productImageUpload;
