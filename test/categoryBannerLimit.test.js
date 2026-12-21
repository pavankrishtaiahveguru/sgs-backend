const { test } = require("node:test");
const assert = require("node:assert/strict");
const bannerRepository = require("../src/repositories/bannerRepository");
const storageService = require("../src/services/storageService");
const bannerService = require("../src/services/bannerService");

const CAT_A = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";
const CAT_B = "72ea2b1f-e2de-428c-88bd-50d7de3cf16b";
const files = {
  desktop_image: [{ buffer: Buffer.from("d") }],
  mobile_image: [{ buffer: Buffer.from("m") }],
};

// In-memory stand-in for hero_banners, honouring the same rules the service
// relies on from the repository (counts include inactive banners).
function setup(t, rows) {
  const originals = { ...bannerRepository };
  const uploads = { upload: storageService.uploadBannerImage, del: storageService.deleteBannerImage };
  const deleted = [];
  bannerRepository.getCategory = async (id) => ({ id });
  bannerRepository.getById = async (id) => rows.find((row) => row.id === id) || null;
  bannerRepository.countInGroup = async (type, categoryId, excludeId) =>
    rows.filter(
      (row) =>
        row.type === type &&
        (!categoryId || row.category_id === categoryId) &&
        row.id !== excludeId,
    ).length;
  bannerRepository.positionExists = async (type, categoryId, position, excludeId) =>
    rows.some(
      (row) =>
        row.type === type &&
        row.category_id === categoryId &&
        row.position === position &&
        row.id !== excludeId,
    );
  bannerRepository.createBanner = async (fields, options) => {
    created.push({ fields, options });
    const row = { id: `new-${rows.length}`, ...fields };
    rows.push(row);
    return row;
  };
  bannerRepository.updateBanner = async (id, fields, options) => {
    updated.push({ id, fields, options });
    return { ...rows.find((row) => row.id === id), ...fields };
  };
  storageService.uploadBannerImage = async ({ type }) => `/uploads/banners/x/${type}.png`;
  storageService.deleteBannerImage = async (image) => deleted.push(image);
  const created = [];
  const updated = [];
  t.after(() => {
    Object.assign(bannerRepository, originals);
    storageService.uploadBannerImage = uploads.upload;
    storageService.deleteBannerImage = uploads.del;
  });
  return { created, updated, deleted };
}

const banner = (id, categoryId, position, active = true, type = "CATEGORY") => ({
  id,
  type,
  category_id: categoryId,
  position,
  active,
  desktop_image: `/uploads/banners/${id}/desktop.png`,
  mobile_image: `/uploads/banners/${id}/mobile.png`,
});

const create = (data) =>
  bannerService.createBanner({ type: "CATEGORY", active: true, ...data }, files);

const rejects = (promise, status, pattern) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.statusCode, status, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });

test("limit constant is 4", () => {
  assert.equal(bannerService.CATEGORY_BANNER_LIMIT, 4);
});

test("creates the first category banner, and passes the authoritative limit to the repository", async (t) => {
  const { created } = setup(t, []);
  await create({ category_id: CAT_A, position: 1 });
  assert.equal(created.length, 1);
  assert.equal(created[0].options.maxPerCategory, 4);
});

test("creates banners up to 4 and rejects the fifth with 409", async (t) => {
  const rows = [];
  setup(t, rows);
  for (const position of [1, 2, 3, 4]) {
    await create({ category_id: CAT_A, position });
  }
  assert.equal(rows.length, 4);
  await rejects(
    create({ category_id: CAT_A, position: 4 }),
    409,
    /Maximum 4 banners are allowed for this category\./,
  );
  assert.equal(rows.length, 4);
});

test("inactive banners count toward the limit", async (t) => {
  const rows = [1, 2, 3, 4].map((position) =>
    banner(`b${position}`, CAT_A, position, position % 2 === 0),
  );
  setup(t, rows);
  await rejects(create({ category_id: CAT_A, position: 1 }), 409);
});

test("the limit is per category", async (t) => {
  const rows = [1, 2, 3, 4].map((position) => banner(`b${position}`, CAT_A, position));
  setup(t, rows);
  await create({ category_id: CAT_B, position: 1 });
  assert.equal(rows.filter((row) => row.category_id === CAT_B).length, 1);
});

test("homepage banners are not subject to the category limit", async (t) => {
  const rows = [
    ...[1, 2, 3, 4].map((position) => banner(`c${position}`, CAT_A, position)),
    ...[1, 2, 3, 4, 5].map((position) => banner(`h${position}`, null, position, true, "HOME")),
  ];
  const { created } = setup(t, rows);
  await bannerService.createBanner({ type: "HOME", position: 6, active: true }, files);
  assert.equal(created.length, 1);
  assert.equal(created[0].options.maxPerCategory, 4); // ignored by repo for HOME
  assert.equal(created[0].fields.category_id, null);
  // ...but HOME keeps its own existing limit of 6.
  await rejects(
    bannerService.createBanner({ type: "HOME", position: 1, active: true }, files),
    400,
    /Homepage can have a maximum of 6/,
  );
});

test("editing is allowed while the category already has 4 banners", async (t) => {
  const rows = [1, 2, 3, 4].map((position) => banner(`b${position}`, CAT_A, position));
  const { updated, deleted } = setup(t, rows);
  const result = await bannerService.updateBanner("b2", { title: "New", active: false });
  assert.equal(result.title, "New");
  assert.equal(updated[0].options.capacityCheck, null);
  assert.deepEqual(deleted, []); // no image replacement -> images preserved
  assert.equal(Object.hasOwn(updated[0].fields, "desktop_image"), false);
  // Re-stating the same category is also not a "category change".
  await bannerService.updateBanner("b3", { category_id: CAT_A, position: 3 });
  assert.equal(updated[1].options.capacityCheck, null);
});

test("moving a banner into a category that already has 4 is rejected", async (t) => {
  const rows = [
    ...[1, 2, 3, 4].map((position) => banner(`a${position}`, CAT_A, position)),
    banner("mover", CAT_B, 1),
  ];
  const { updated } = setup(t, rows);
  await rejects(
    bannerService.updateBanner("mover", { category_id: CAT_A, position: 1 }),
    409,
    /Maximum 4 banners/,
  );
  assert.equal(updated.length, 0);
});

test("moving into a category with room delegates the locked check to the repository", async (t) => {
  const rows = [banner("a1", CAT_A, 1), banner("mover", CAT_B, 1)];
  const { updated } = setup(t, rows);
  await bannerService.updateBanner("mover", { category_id: CAT_A, position: 2 });
  assert.deepEqual(updated[0].options.capacityCheck, { categoryId: CAT_A, max: 4 });
});

test("a homepage banner converted to a category banner is capacity-checked", async (t) => {
  const rows = [
    ...[1, 2, 3, 4].map((position) => banner(`a${position}`, CAT_A, position)),
    banner("home", null, 1, true, "HOME"),
  ];
  setup(t, rows);
  await rejects(
    bannerService.updateBanner("home", { type: "CATEGORY", category_id: CAT_A, position: 1 }),
    409,
  );
});

test("creation is possible again after a banner is deleted", async (t) => {
  const rows = [1, 2, 3, 4].map((position) => banner(`b${position}`, CAT_A, position));
  const { deleted } = setup(t, rows);
  bannerRepository.deleteAndReindex = async (id) => {
    const index = rows.findIndex((row) => row.id === id);
    return rows.splice(index, 1)[0];
  };
  await rejects(create({ category_id: CAT_A, position: 4 }), 409);
  await bannerService.deleteBanner("b4");
  assert.deepEqual(deleted.sort(), [
    "/uploads/banners/b4/desktop.png",
    "/uploads/banners/b4/mobile.png",
  ]); // existing image cleanup preserved
  await create({ category_id: CAT_A, position: 4 });
  assert.equal(rows.length, 4);
});

test("reorder accepts position 4 for category banners and rejects 5", async (t) => {
  const calls = [];
  setup(t, []);
  bannerRepository.reorder = async (...args) => {
    calls.push(args);
    return [];
  };
  await bannerService.reorderBanners({
    type: "CATEGORY",
    category_id: CAT_A,
    items: [{ id: "a", position: 4 }],
  });
  assert.equal(calls.length, 1);
  await rejects(
    bannerService.reorderBanners({
      type: "CATEGORY",
      category_id: CAT_A,
      items: [{ id: "a", position: 5 }],
    }),
    400,
  );
});
