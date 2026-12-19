const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const pool = require("../src/config/database");
const reelRepository = require("../src/repositories/reelRepository");
const storageService = require("../src/services/storageService");
const reelService = require("../src/services/reelService");

const REEL_ID = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";

function stub(target, replacements) {
  const originals = {};
  for (const [key, value] of Object.entries(replacements)) {
    originals[key] = target[key];
    target[key] = value;
  }
  return () => Object.assign(target, originals);
}

test("creating a reel without title/category uploads the thumbnail and keeps order/status", async () => {
  let created;
  const restore = [
    stub(reelRepository, {
      positionExists: async () => false,
      createReel: async (fields) => {
        created = fields;
        return { id: REEL_ID, ...fields };
      },
    }),
    stub(storageService, {
      uploadReelThumbnail: async () => "/uploads/instagram-reels/a/b.png",
      uploadReelVideo: async () => "/uploads/instagram-reels/a/v.mp4",
    }),
  ];
  try {
    const reel = await reelService.createReel(
      { reel_url: "https://www.instagram.com/reel/ABC/", position: 2, active: false },
      { buffer: Buffer.from("img") },
      { buffer: Buffer.from("video") },
    );
    assert.equal(created.video_url, "/uploads/instagram-reels/a/v.mp4");
    assert.equal(reel.thumbnail, "/uploads/instagram-reels/a/b.png");
    assert.equal(created.position, 2);
    assert.equal(created.active, false);
    assert.equal(Object.hasOwn(created, "title"), false);
    assert.equal(Object.hasOwn(created, "category"), false);
  } finally {
    restore.reverse().forEach((fn) => fn());
  }
});

test("creating a reel with a taken position is rejected", async () => {
  const restore = stub(reelRepository, { positionExists: async () => true });
  try {
    await assert.rejects(
      reelService.createReel({ reel_url: "u", position: 1 }, {}),
      { statusCode: 409 },
    );
  } finally {
    restore();
  }
});

test("editing a reel without title/category preserves the thumbnail and sends only given fields", async () => {
  const existing = { id: REEL_ID, position: 1, thumbnail: "/uploads/instagram-reels/old.png" };
  let updatedFields;
  const deleted = [];
  const restore = [
    stub(reelRepository, {
      getById: async () => existing,
      positionExists: async () => false,
      updateReel: async (_id, fields) => {
        updatedFields = fields;
        return { ...existing, ...fields };
      },
    }),
    stub(storageService, {
      uploadReelThumbnail: async () => "/uploads/instagram-reels/new.png",
      deleteReelThumbnail: async (image) => deleted.push(image),
    }),
  ];
  try {
    await reelService.updateReel(REEL_ID, {
      reel_url: "https://www.instagram.com/reel/NEW/",
      active: false,
    });
    assert.deepEqual(updatedFields, {
      active: false,
      url: "https://www.instagram.com/reel/NEW/",
    });
    assert.deepEqual(deleted, []);

    const replaced = await reelService.updateReel(REEL_ID, { position: 4 }, { buffer: Buffer.from("x") });
    assert.equal(replaced.thumbnail, "/uploads/instagram-reels/new.png");
    assert.deepEqual(deleted, [existing.thumbnail]);
  } finally {
    restore.reverse().forEach((fn) => fn());
  }
});

test("reel SQL no longer references title/category and the public API returns only storefront fields", async () => {
  const queries = [];
  const restore = stub(pool, {
    query: async (sql, params) => {
      queries.push(sql);
      if (/INSERT/.test(sql)) return { rows: [{ id: REEL_ID }] };
      if (/AS reel_url/.test(sql)) {
        assert.match(sql, /SELECT id, url AS reel_url, thumbnail, video_url, position\s+FROM/);
        return { rows: [{ id: REEL_ID, reel_url: "u", thumbnail: "t", video_url: "v", position: 1 }] };
      }
      return {
        rows: [{ id: REEL_ID, url: "u", thumbnail: "t", position: 1, active: true }],
      };
    },
  });
  try {
    const publicReels = await reelRepository.getPublicReels();
    assert.deepEqual(Object.keys(publicReels[0]).sort(), ["id", "position", "reel_url", "thumbnail", "video_url"]);
    assert.match(queries[0], /WHERE active = TRUE/);
    assert.match(queries[0], /ORDER BY position ASC/);

    await reelRepository.createReel({ reel_url: "u", thumbnail: "t", position: 1, active: true });
    const admin = await reelRepository.getAll();
    assert.equal(Object.hasOwn(admin[0], "title"), false);
    assert.equal(Object.hasOwn(admin[0], "category"), false);
    for (const sql of queries) assert.doesNotMatch(sql, /\btitle\b|\bcategory\b/);
  } finally {
    restore();
  }
});

test("migration 040 only drops title/category and is idempotent", () => {
  const dir = path.join(__dirname, "../src/database/migrations");
  const sql = fs.readFileSync(path.join(dir, "040_remove_instagram_reel_title_category.sql"), "utf8");
  assert.match(sql, /DROP COLUMN IF EXISTS title/);
  assert.match(sql, /DROP COLUMN IF EXISTS category/);
  assert.doesNotMatch(sql, /DELETE|TRUNCATE|DROP TABLE/i);
});

const OLD_VIDEO = "/uploads/instagram-reels/a/old.mp4";
const NEW_VIDEO = "/uploads/instagram-reels/a/new.mp4";

async function withStubs({ repository = {}, storage = {} }, run) {
  const log = [];
  const restore = [
    stub(reelRepository, {
      positionExists: async () => false,
      getById: async () => ({ id: REEL_ID, position: 1, thumbnail: null, video_url: OLD_VIDEO }),
      createReel: async (fields) => ({ id: REEL_ID, ...fields }),
      updateReel: async (_id, fields) => {
        log.push(["update", fields]);
        return { id: REEL_ID, ...fields };
      },
      isVideoReferenced: async () => false,
      ...repository,
    }),
    stub(storageService, {
      uploadReelVideo: async () => NEW_VIDEO,
      deleteReelVideo: async (url) => log.push(["delete", url]),
      deleteReelThumbnail: async () => {},
      reportCleanupFailure: () => {},
      ...storage,
    }),
  ];
  try {
    await run(log);
  } finally {
    restore.reverse().forEach((fn) => fn());
  }
}

const video = { buffer: Buffer.from("video") };

test("a new reel without a video is rejected", () =>
  withStubs({}, async () => {
    await assert.rejects(reelService.createReel({ position: 1 }), { statusCode: 400 });
  }));

test("replacing a video deletes the old file only after the record is updated", () =>
  withStubs({}, async (log) => {
    await reelService.updateReel(REEL_ID, { active: true }, undefined, video);
    assert.deepEqual(log, [["update", { active: true, video_url: NEW_VIDEO }], ["delete", OLD_VIDEO]]);
  }));

test("editing without a new video keeps the existing one", () =>
  withStubs({}, async (log) => {
    await reelService.updateReel(REEL_ID, { position: 2 });
    assert.deepEqual(log, [["update", { position: 2 }]]);
  }));

test("a video another reel still uses is not deleted", () =>
  withStubs({ repository: { isVideoReferenced: async () => true } }, async (log) => {
    await reelService.updateReel(REEL_ID, {}, undefined, video);
    assert.equal(log.some(([action]) => action === "delete"), false);
  }));

test("a failed upload leaves the record and old video untouched", () =>
  withStubs({ storage: { uploadReelVideo: async () => { throw new Error("disk full"); } } }, async (log) => {
    await assert.rejects(reelService.updateReel(REEL_ID, {}, undefined, video), /disk full/);
    assert.deepEqual(log, []);
  }));

test("a failed database write removes only the newly uploaded video", () =>
  withStubs({ repository: { updateReel: async () => { throw new Error("db down"); }, createReel: async () => { throw new Error("db down"); } } }, async (log) => {
    await assert.rejects(reelService.updateReel(REEL_ID, {}, undefined, video), /db down/);
    await assert.rejects(reelService.createReel({ position: 3 }, undefined, video), /db down/);
    assert.deepEqual(log, [["delete", NEW_VIDEO], ["delete", NEW_VIDEO]]);
  }));

test("video upload is refused on Vercel's temporary filesystem", async () => {
  const previous = process.env.VERCEL;
  process.env.VERCEL = "1";
  try {
    await assert.rejects(storageService.uploadReelVideo({ reelId: REEL_ID, file: video }), { statusCode: 503 });
  } finally {
    if (previous === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previous;
  }
});

test("admin reel writes require authentication", async () => {
  const app = require("../src/app");
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/admin/instagram-reels`;
    for (const [method, url] of [["POST", base], ["PUT", `${base}/${REEL_ID}`], ["DELETE", `${base}/${REEL_ID}`]]) {
      assert.equal((await fetch(url, { method })).status, 401, method);
    }
  } finally {
    server.close();
  }
});
