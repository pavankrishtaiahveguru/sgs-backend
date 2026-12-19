const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Never reach a real database: the repository below is replaced in memory.
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
const { env } = require("../src/config/env");
const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-reel-upload-"));
env.uploadDir = uploadRoot;

const express = require("express");
const reelRepository = require("../src/repositories/reelRepository");
const storageService = require("../src/services/storageService");
const adminReelRoutes = require("../src/routes/adminReelRoutes");
const { errorHandler } = require("../src/middlewares/errorMiddleware");

let rows = [];
const copy = (row) => (row ? { ...row } : null);
Object.assign(reelRepository, {
  positionExists: async (position, id) => rows.some((r) => r.position === position && r.id !== id),
  getById: async (id) => copy(rows.find((r) => r.id === id)),
  createReel: async (fields) => {
    const row = { id: "62ea2b1f-e2de-428c-88bd-50d7de3cf16a", ...fields };
    rows.push(row);
    return copy(row);
  },
  updateReel: async (id, { url, ...fields }) => {
    const row = rows.find((r) => r.id === id);
    Object.assign(row, fields, url && { reel_url: url });
    return copy(row);
  },
  isVideoReferenced: async (url) => rows.some((r) => r.video_url === url),
});

const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(64)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const REEL_URL = "https://www.instagram.com/reel/DgX0XhjtB2e/";

let server;
let base;
before(() => {
  const app = express();
  app.use("/reels", adminReelRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/reels`;
});
after(() => {
  server.close();
  fs.rmSync(uploadRoot, { recursive: true, force: true });
});
beforeEach(() => {
  rows = [];
});

async function send(method, url, files = []) {
  const form = new FormData();
  form.append("reel_url", REEL_URL);
  form.append("position", "1");
  form.append("active", "true");
  for (const [field, content, name, type] of files) {
    form.append(field, new Blob([content], { type }), name);
  }
  const response = await fetch(url, { method, body: form });
  return { status: response.status, body: await response.json() };
}

const video = (content = mp4, name = "video.mp4", type = "video/mp4") => ["video", content, name, type];
const thumbnail = ["thumbnail", png, "cover.png", "image/png"];
const onDisk = (url) => fs.existsSync(path.join(uploadRoot, url.slice("/uploads/".length)));
async function createReel(files = [video()]) {
  const result = await send("POST", base, files);
  assert.equal(result.status, 201, result.body.message);
  return result.body.data.reel;
}

test("creates a reel with video and thumbnail and returns both URLs", async () => {
  const reel = await createReel([video(), thumbnail]);
  assert.equal(reel.reel_url, REEL_URL);
  assert.match(reel.video_url, /^\/uploads\/instagram-reels\/.+\.mp4$/);
  assert.match(reel.thumbnail, /\.png$/);
  assert.ok(onDisk(reel.video_url) && onDisk(reel.thumbnail));
});

test("accepts a 9.4 MB replacement video and removes the old file", async () => {
  const reel = await createReel();
  const large = Buffer.concat([mp4, Buffer.alloc(Math.round(9.4 * 1024 * 1024))]);
  const result = await send("PUT", `${base}/${reel.id}`, [video(large)]);
  assert.equal(result.status, 200, result.body.message);
  const next = result.body.data.reel.video_url;
  assert.notEqual(next, reel.video_url);
  assert.ok(onDisk(next));
  assert.equal(onDisk(reel.video_url), false);
});

test("editing without a file keeps the existing video", async () => {
  const reel = await createReel();
  const result = await send("PUT", `${base}/${reel.id}`);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.reel.video_url, reel.video_url);
  assert.ok(onDisk(reel.video_url));
});

test("rejected uploads return a clear 400 and leave the old video intact", async () => {
  const reel = await createReel();
  const tooLarge = Buffer.concat([mp4, Buffer.alloc(env.maxVideoSizeMb * 1024 * 1024)]);
  const cases = [
    [[video(mp4, "video.mov", "video/quicktime")], /Only MP4 and WebM/],
    [[video(Buffer.from("not a video"))], /does not match/],
    [[video(tooLarge)], /Video size must not exceed 25 MB/],
    [[["clip", mp4, "video.mp4", "video/mp4"]], /Unexpected file upload/],
    [[video(), video()], /Unexpected file upload/],
  ];
  for (const [files, message] of cases) {
    const result = await send("PUT", `${base}/${reel.id}`, files);
    assert.equal(result.status, 400, String(message));
    assert.match(result.body.message, message);
    assert.equal(rows[0].video_url, reel.video_url);
    assert.ok(onDisk(reel.video_url));
  }
});

test("a storage failure is a server error and keeps the old video", async () => {
  const reel = await createReel();
  const original = storageService.uploadReelVideo;
  storageService.uploadReelVideo = async () => {
    throw new Error("disk exploded at /secret/path");
  };
  try {
    const result = await send("PUT", `${base}/${reel.id}`, [video()]);
    assert.equal(result.status, 500);
    assert.equal(result.body.message, "An unexpected server error occurred.");
    assert.equal(rows[0].video_url, reel.video_url);
    assert.ok(onDisk(reel.video_url));
  } finally {
    storageService.uploadReelVideo = original;
  }
});
