const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  createBannerSchema,
  updateBannerSchema,
  reorderBannerSchema,
} = require("../src/validators/bannerValidators");

const categoryId = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";

test("validates homepage and category banner types", () => {
  const home = createBannerSchema.parse({
    type: "HOME",
    position: "3",
    title: "Wedding Collection",
    active: "true",
    cta_text: "Legacy category label",
    cta_url: "/category/legacy-category",
  });
  assert.equal(home.position, 3);
  assert.equal(home.active, true);
  assert.equal(Object.hasOwn(home, "cta_text"), false);
  assert.equal(Object.hasOwn(home, "cta_url"), false);

  assert.equal(
    createBannerSchema.safeParse({
      type: "CATEGORY",
      position: 1,
    }).success,
    false,
  );
  assert.equal(
    createBannerSchema.safeParse({
      type: "CATEGORY",
      category_id: categoryId,
      position: 4,
    }).success,
    true,
  );
  assert.equal(
    createBannerSchema.safeParse({
      type: "CATEGORY",
      category_id: categoryId,
      position: 5,
    }).success,
    false,
  );
});

test("allows homepage and category banners without scheduling fields", () => {
  const homepage = createBannerSchema.safeParse({
    type: "HOME",
    position: 1,
  });
  assert.equal(homepage.success, true);

  const category = createBannerSchema.safeParse({
    type: "CATEGORY",
    category_id: categoryId,
    position: 1,
  });
  assert.equal(category.success, true);

  const update = updateBannerSchema.parse({
    active: "false",
    cta_text: "Legacy category label",
    cta_url: "/category/legacy-category",
  });
  assert.deepEqual(update, { active: false });
});

test("allows partial banner updates and validates reorder positions", () => {
  assert.deepEqual(updateBannerSchema.parse({ active: "false" }), {
    active: false,
  });

  const reorder = reorderBannerSchema.parse({
    type: "HOME",
    items: [
      { id: "10000000-0000-4000-8000-000000000001", position: "1" },
      { id: "10000000-0000-4000-8000-000000000002", position: "2" },
    ],
  });
  assert.equal(reorder.items[0].position, 1);
});
