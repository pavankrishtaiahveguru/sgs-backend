const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { env } = require("../config/env");
const { validateImageFile } = require("../utils/imageValidation");
const { validateVideoFile } = require("../utils/videoValidation");
const AppError = require("../utils/appError");

const UPLOAD_FOLDERS = new Set([
  "banners",
  "categories",
  "instagram-reels",
  "products",
  "subcategories",
  "nested-subcategories",
]);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IMAGE_FILENAME_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpe?g|png|webp)$/i;

const VIDEO_FILENAME_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:mp4|webm)$/i;

function isWithinDirectory(root, candidate) {
  const relativePath = path.relative(root, candidate);
  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath))
  );
}

function getUploadRoot() {
  return path.resolve(env.uploadDir);
}

async function ensureUploadRoot() {
  const uploadRoot = getUploadRoot();
  try {
    await fs.mkdir(uploadRoot, { recursive: true, mode: 0o750 });
    await fs.access(uploadRoot, fs.constants.W_OK);
  } catch (error) {
    console.error("Configured image storage directory is unavailable.", {
      errorCode: error.code || "FILESYSTEM_FAILURE",
    });
    throw new AppError("Configured image storage directory is not writable.", 503);
  }
  return uploadRoot;
}

// Startup check for a long-running host. With requireExisting (production) the
// directory must already exist, so an unmounted or mistyped persistent path
// stops the process instead of silently creating files on the wrong disk. It
// then proves the process can create, read and delete a file there.
async function verifyUploadStorage({ requireExisting = false } = {}) {
  const uploadRoot = getUploadRoot();
  try {
    if (requireExisting) {
      const stats = await fs.stat(uploadRoot);
      if (!stats.isDirectory()) throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    } else {
      await fs.mkdir(uploadRoot, { recursive: true, mode: 0o750 });
    }
    const probe = path.join(uploadRoot, `.write-test-${randomUUID()}`);
    const payload = randomUUID();
    await fs.writeFile(probe, payload, { flag: "wx", mode: 0o600 });
    try {
      if ((await fs.readFile(probe, "utf8")) !== payload) {
        throw Object.assign(new Error("read mismatch"), { code: "EIO" });
      }
    } finally {
      await fs.unlink(probe);
    }
  } catch (error) {
    console.error("Configured image storage directory is unavailable.", {
      errorCode: error.code || "FILESYSTEM_FAILURE",
      requireExisting,
    });
    throw new AppError(
      requireExisting
        ? "The configured UPLOAD_DIR must exist and be readable and writable by the API process."
        : "Configured image storage directory is not writable.",
      503,
    );
  }
  return uploadRoot;
}

async function uploadImage({ folder, entityId, file, validate = validateImageFile }) {
  if (!UPLOAD_FOLDERS.has(folder) || !UUID_PATTERN.test(entityId || "")) {
    throw new AppError("Invalid image storage location.", 400);
  }
  const { extension } = validate(file);
  const uploadRoot = await ensureUploadRoot();
  const entityDirectory = path.resolve(uploadRoot, folder, entityId);
  if (!isWithinDirectory(uploadRoot, entityDirectory)) {
    throw new AppError("Invalid image storage location.", 400);
  }

  const filename = `${randomUUID()}${extension}`;
  let imagePath;
  try {
    await fs.mkdir(entityDirectory, { recursive: true, mode: 0o750 });
    const realRoot = await fs.realpath(uploadRoot);
    const realDirectory = await fs.realpath(entityDirectory);
    if (!isWithinDirectory(realRoot, realDirectory)) {
      throw new AppError("Image storage path is outside the configured upload directory.", 400);
    }
    imagePath = path.join(realDirectory, filename);
    await fs.writeFile(imagePath, file.buffer, {
      flag: "wx",
      mode: 0o640,
    });
  } catch (error) {
    if (imagePath) {
      try {
        await fs.unlink(imagePath);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") {
          reportCleanupFailure("Failed image upload rollback", cleanupError);
        }
      }
    }
    if (error instanceof AppError) throw error;
    console.error("Image storage write failed.", {
      folder,
      errorCode: error.code || "FILESYSTEM_FAILURE",
    });
    throw new AppError("Unable to store the uploaded image.", 503);
  }

  return `/uploads/${folder}/${entityId}/${filename}`;
}

async function deleteImage(imageUrl, expectedFolder, filenamePattern = IMAGE_FILENAME_PATTERN) {
  if (!imageUrl || typeof imageUrl !== "string") return;
  if (!imageUrl.startsWith("/uploads/")) return;

  const match = imageUrl.match(
    /^\/uploads\/(banners|categories|instagram-reels|products|subcategories|nested-subcategories)\/([^/]+)\/([^/]+)$/,
  );
  if (
    !match ||
    match[1] !== expectedFolder ||
    !UUID_PATTERN.test(match[2]) ||
    !filenamePattern.test(match[3])
  ) {
    throw new AppError("Invalid local image reference.", 400);
  }

  const uploadRoot = getUploadRoot();
  const entityDirectory = path.resolve(uploadRoot, expectedFolder, match[2]);
  const imagePath = path.resolve(entityDirectory, match[3]);
  if (
    !isWithinDirectory(uploadRoot, entityDirectory) ||
    !isWithinDirectory(entityDirectory, imagePath)
  ) {
    throw new AppError("Invalid local image reference.", 400);
  }

  try {
    const realRoot = await fs.realpath(uploadRoot);
    const realDirectory = await fs.realpath(entityDirectory);
    const realImagePath = await fs.realpath(imagePath);
    if (
      !isWithinDirectory(realRoot, realDirectory) ||
      !isWithinDirectory(realDirectory, realImagePath)
    ) {
      throw new AppError("Image storage path is outside the configured upload directory.", 400);
    }
    const imageStats = await fs.lstat(imagePath);
    if (!imageStats.isFile() || imageStats.isSymbolicLink()) {
      throw new AppError("Invalid local image file.", 400);
    }
    await fs.unlink(imagePath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    if (error instanceof AppError) throw error;
    console.error("Image storage deletion failed.", {
      folder: expectedFolder,
      errorCode: error.code || "FILESYSTEM_FAILURE",
    });
    throw new AppError("Unable to remove the image from storage.", 503);
  }
}

function uploadCategoryImage({ categoryId, file }) {
  return uploadImage({ folder: "categories", entityId: categoryId, file });
}

function uploadProductImage({ productId, file }) {
  return uploadImage({ folder: "products", entityId: productId, file });
}

function uploadBannerImage({ bannerId, type, file }) {
  if (!["desktop", "mobile"].includes(type)) {
    throw new AppError("Invalid banner image type.", 400);
  }
  return uploadImage({ folder: "banners", entityId: bannerId, file });
}

function uploadReelThumbnail({ reelId, file }) {
  return uploadImage({ folder: "instagram-reels", entityId: reelId, file });
}

async function uploadReelVideo({ reelId, file }) {
  // Vercel's filesystem is temporary: a video saved there would disappear.
  // Refuse the upload instead of recording a URL that will stop working.
  if (process.env.VERCEL) {
    throw new AppError(
      "Video upload needs persistent storage, which is not configured on this deployment.",
      503,
    );
  }
  return uploadImage({
    folder: "instagram-reels",
    entityId: reelId,
    file,
    validate: validateVideoFile,
  });
}

function uploadSubcategoryImage({ subcategoryId, file }) {
  return uploadImage({ folder: "subcategories", entityId: subcategoryId, file });
}

function uploadNestedSubcategoryImage({ nestedSubcategoryId, file }) {
  return uploadImage({
    folder: "nested-subcategories",
    entityId: nestedSubcategoryId,
    file,
  });
}

function deleteNestedSubcategoryImage(imageUrl) {
  return deleteImage(imageUrl, "nested-subcategories");
}

function deleteCategoryImage(imageUrl) {
  return deleteImage(imageUrl, "categories");
}

function deleteProductImage(imageUrl) {
  return deleteImage(imageUrl, "products");
}

function deleteBannerImage(imageUrl) {
  return deleteImage(imageUrl, "banners");
}

function deleteReelThumbnail(imageUrl) {
  return deleteImage(imageUrl, "instagram-reels");
}

function deleteReelVideo(videoUrl) {
  return deleteImage(videoUrl, "instagram-reels", VIDEO_FILENAME_PATTERN);
}

function deleteSubcategoryImage(imageUrl) {
  return deleteImage(imageUrl, "subcategories");
}

function reportCleanupFailure(operation, error) {
  console.error(`${operation} image cleanup failed.`, {
    errorCode: error.code || "FILESYSTEM_FAILURE",
  });
}

module.exports = {
  ensureUploadRoot,
  verifyUploadStorage,
  reportCleanupFailure,
  uploadCategoryImage,
  deleteCategoryImage,
  uploadProductImage,
  deleteProductImage,
  uploadBannerImage,
  deleteBannerImage,
  uploadReelThumbnail,
  deleteReelThumbnail,
  uploadReelVideo,
  deleteReelVideo,
  uploadSubcategoryImage,
  deleteSubcategoryImage,
  uploadNestedSubcategoryImage,
  deleteNestedSubcategoryImage,
};
