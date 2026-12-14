const { test } = require("node:test");
const assert = require("node:assert/strict");
const normalizeSlug = require("../src/utils/slug");
const {
  createSubcategorySchema,
  updateSubcategorySchema,
  reorderSubcategoriesSchema,
} = require("../src/validators/subcategoryValidators");

const categoryId = "62ea2b1f-e2de-428c-88bd-50d7de3cf16a";
const firstSubcategoryId = "10000000-0000-4000-8000-000000000001";
const secondSubcategoryId = "10000000-0000-4000-8000-000000000002";

test("parses subcategory fields and normalizes slug input", () => {
  const parsed = createSubcategorySchema.parse({
    category_id: categoryId,
    name: "Temple Jewellery",
    slug: "",
    display_order: "3",
    active: "false",
  });

  assert.equal(parsed.display_order, 3);
  assert.equal(parsed.active, false);
  assert.equal(normalizeSlug(parsed.slug || parsed.name), "temple-jewellery");
});

test("allows partial subcategory updates and rejects empty updates", () => {
  assert.deepEqual(
    updateSubcategorySchema.parse({
      active: "false",
    }),
    {
      active: false,
    },
  );
  assert.equal(updateSubcategorySchema.safeParse({}).success, false);
});

test("validates reorder IDs and numeric order values", () => {
  const parsed = reorderSubcategoriesSchema.parse({
    items: [
      { id: firstSubcategoryId, display_order: "1" },
      { id: secondSubcategoryId, display_order: 2 },
    ],
  });

  assert.equal(parsed.items[0].display_order, 1);
  assert.equal(
    reorderSubcategoriesSchema.safeParse({
      items: [
        { id: firstSubcategoryId, display_order: 1 },
        { id: firstSubcategoryId, display_order: 2 },
      ],
    }).success,
    false,
  );
});
