const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  createReelSchema,
  updateReelSchema,
  reorderReelsSchema,
} = require("../src/validators/reelValidators");

test("validates Instagram Reel URLs and reel fields", () => {
  const reel = createReelSchema.parse({
    reel_url: "https://www.instagram.com/reel/ABC123/",
    position: "2",
    active: "true",
  });
  assert.equal(reel.position, 2);
  assert.equal(reel.active, true);

  assert.equal(
    createReelSchema.safeParse({
      reel_url: "https://google.com",
      position: 1,
    }).success,
    false,
  );
});

test("allows partial reel updates and rejects invalid positions", () => {
  assert.deepEqual(updateReelSchema.parse({ active: "false" }), {
    active: false,
  });
  assert.equal(
    updateReelSchema.safeParse({ position: 0 }).success,
    false,
  );
});

test("validates reel reorder IDs and unique positions", () => {
  const parsed = reorderReelsSchema.parse({
    items: [
      { id: "10000000-0000-4000-8000-000000000001", position: "1" },
      { id: "10000000-0000-4000-8000-000000000002", position: "2" },
    ],
  });
  assert.equal(parsed.items[1].position, 2);
  assert.equal(
    reorderReelsSchema.safeParse({
      items: [
        { id: "10000000-0000-4000-8000-000000000001", position: 1 },
        { id: "10000000-0000-4000-8000-000000000002", position: 1 },
      ],
    }).success,
    false,
  );
});

test("reel creation requires only a valid URL and position; title/category are ignored", () => {
  const parsed = createReelSchema.parse({
    reel_url: "https://www.instagram.com/reel/ABC123/",
    position: 1,
    title: "Legacy title",
    category: "Legacy category",
  });
  assert.equal(Object.hasOwn(parsed, "title"), false);
  assert.equal(Object.hasOwn(parsed, "category"), false);
  assert.equal(parsed.active, true);

  assert.equal(createReelSchema.safeParse({ position: 1 }).success, false);
  assert.equal(
    createReelSchema.safeParse({ reel_url: "", position: 1 }).success,
    false,
  );
});

test("reel updates work without title/category and still validate the URL", () => {
  assert.deepEqual(updateReelSchema.parse({ position: "3", title: "x" }), {
    position: 3,
  });
  assert.equal(
    updateReelSchema.safeParse({ reel_url: "https://example.com/reel/1" }).success,
    false,
  );
  assert.equal(updateReelSchema.safeParse({ title: "only legacy" }).success, false);
});

test("Instagram URLs are normalized and tracking parameters removed", () => {
  const { reel_url } = createReelSchema.parse({
    reel_url: "https://instagram.com/reels/DgX0XhjtB2e/?igsh=abc&utm_source=qr",
    position: 1,
  });
  assert.equal(reel_url, "https://www.instagram.com/reel/DgX0XhjtB2e/");
  for (const bad of [
    "http://www.instagram.com/reel/DgX0XhjtB2e/",
    "https://instagram.com.evil.test/reel/DgX0XhjtB2e/",
    "https://www.instagram.com/shringar.general_store.kmr",
  ]) {
    assert.equal(createReelSchema.safeParse({ reel_url: bad, position: 1 }).success, false, bad);
  }
});
