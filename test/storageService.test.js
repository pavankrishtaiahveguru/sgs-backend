const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { after, test } = require("node:test");
const assert = require("node:assert/strict");
const { env } = require("../src/config/env");

const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-image-storage-"));
env.uploadDir = uploadRoot;
const storageService = require("../src/services/storageService");

const pngFile = {
  originalname: "image.png",
  mimetype: "image/png",
  size: 8,
  buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};

after(async () => {
  await fs.promises.rm(uploadRoot, { recursive: true, force: true });
});

test("stores uploaded images under generated paths and deletes them safely", async () => {
  const categoryId = randomUUID();
  const imagePath = await storageService.uploadCategoryImage({
    categoryId,
    file: pngFile,
  });
  const diskPath = path.join(uploadRoot, imagePath.slice("/uploads/".length));

  assert.match(imagePath, /^\/uploads\/categories\/[0-9a-f-]+\/[0-9a-f-]+\.png$/i);
  assert.deepEqual(await fs.promises.readFile(diskPath), pngFile.buffer);

  await storageService.deleteCategoryImage(imagePath);
  await storageService.deleteCategoryImage(imagePath);
  await assert.rejects(fs.promises.access(diskPath), { code: "ENOENT" });
});

test("does not delete external legacy URLs or accept traversal paths", async () => {
  await assert.doesNotReject(
    storageService.deleteCategoryImage("https://legacy.example/image.png"),
  );
  await assert.rejects(
    storageService.deleteCategoryImage(
      `/uploads/categories/${randomUUID()}/../../outside.png`,
    ),
    { statusCode: 400 },
  );
});

test("refuses symlinked upload directories that point outside the upload root", async () => {
  const productId = randomUUID();
  const outsideDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "sgs-image-outside-"),
  );
  const productDirectory = path.join(uploadRoot, "products", productId);
  await fs.promises.mkdir(path.dirname(productDirectory), { recursive: true });
  await fs.promises.symlink(outsideDirectory, productDirectory);

  await assert.rejects(
    storageService.uploadProductImage({ productId, file: pngFile }),
    { statusCode: 400 },
  );
  assert.deepEqual(await fs.promises.readdir(outsideDirectory), []);

  await fs.promises.rm(productDirectory);
  await fs.promises.rm(outsideDirectory, { recursive: true, force: true });
});
