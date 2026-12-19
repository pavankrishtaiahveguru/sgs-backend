const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { env } = require("../src/config/env");

const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-video-storage-"));
env.uploadDir = uploadRoot;
const { validateVideoFile } = require("../src/utils/videoValidation");
const storageService = require("../src/services/storageService");

const mp4 = (over = {}) => ({
  originalname: "reel.mp4",
  mimetype: "video/mp4",
  size: 20,
  buffer: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(8)]),
  ...over,
});
const webm = {
  originalname: "reel.webm",
  mimetype: "video/webm",
  size: 8,
  buffer: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]),
};

test("accepts MP4 and WebM by extension, MIME type and signature", () => {
  assert.equal(validateVideoFile(mp4()).extension, ".mp4");
  assert.equal(validateVideoFile(webm).extension, ".webm");
});

test("rejects other formats, spoofed content and oversize videos", () => {
  assert.throws(() => validateVideoFile(mp4({ originalname: "r.mov", mimetype: "video/quicktime" })), { statusCode: 400 });
  assert.throws(() => validateVideoFile(mp4({ originalname: "r.exe" })), { statusCode: 400 });
  assert.throws(() => validateVideoFile(mp4({ buffer: Buffer.from("not a video at all") })), /does not match/);
  assert.throws(() => validateVideoFile({ ...webm, mimetype: "video/mp4", originalname: "r.mp4" }), /does not match/);
  assert.throws(() => validateVideoFile(mp4({ size: env.maxVideoSizeMb * 1024 * 1024 + 1 })), /must not exceed/);
});

test("stores and deletes reel videos under generated paths only", async () => {
  const reelId = randomUUID();
  const url = await storageService.uploadReelVideo({ reelId, file: mp4() });
  assert.match(url, new RegExp(`^/uploads/instagram-reels/${reelId}/[0-9a-f-]{36}\\.mp4$`));
  const disk = path.join(uploadRoot, url.slice("/uploads/".length));
  assert.ok(fs.existsSync(disk));
  await assert.rejects(storageService.deleteReelThumbnail(url), { statusCode: 400 });
  await storageService.deleteReelVideo(url);
  assert.equal(fs.existsSync(disk), false);
  await storageService.deleteReelVideo("https://example.com/x.mp4");
  await assert.rejects(storageService.deleteReelVideo("/uploads/instagram-reels/x/../../y.mp4"), { statusCode: 400 });
  fs.rmSync(uploadRoot, { recursive: true, force: true });
});
