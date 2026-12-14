const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  createReelSchema,
  updateReelSchema,
  reorderReelsSchema,
} = require("../src/validators/reelValidators");

test("validates Instagram Reel URLs and reel fields", () => {
  const reel = createReelSchema.parse({
    title: "New Jewellery Collection",
    reel_url: "https://www.instagram.com/reel/ABC123/",
    position: "2",
    active: "true",
  });
  assert.equal(reel.position, 2);
  assert.equal(reel.active, true);

  assert.equal(
    createReelSchema.safeParse({
      title: "Invalid",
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
