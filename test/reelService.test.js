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
    }),
  ];
  try {
    const reel = await reelService.createReel(
      { reel_url: "https://www.instagram.com/reel/ABC/", position: 2, active: false },
      { buffer: Buffer.from("img") },
    );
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
        assert.match(sql, /SELECT id, url AS reel_url, thumbnail, position\s+FROM/);
        return { rows: [{ id: REEL_ID, reel_url: "u", thumbnail: "t", position: 1 }] };
      }
      return {
        rows: [{ id: REEL_ID, url: "u", thumbnail: "t", position: 1, active: true }],
      };
    },
  });
  try {
    const publicReels = await reelRepository.getPublicReels();
    assert.deepEqual(Object.keys(publicReels[0]).sort(), ["id", "position", "reel_url", "thumbnail"]);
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
