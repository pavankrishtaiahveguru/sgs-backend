const { test } = require("node:test");
const assert = require("node:assert/strict");
const normalizeSlug = require("../src/utils/slug");
const {
  createCategorySchema,
  updateCategorySchema,
} = require("../src/validators/categoryValidators");

test("normalizes category slugs and strips accents", () => {
  assert.equal(normalizeSlug("  Café & Jewellery  "), "cafe-jewellery");
});

test("parses multipart category form values", () => {
  const parsed = createCategorySchema.parse({
    name: " Imitation Jewellery ",
    slug: "",
    description: "",
    display_order: "3",
    active: "false",
  });

  assert.equal(parsed.name, "Imitation Jewellery");
  assert.equal(parsed.display_order, 3);
  assert.equal(parsed.active, false);
});

test("allows partial category updates", () => {
  const parsed = updateCategorySchema.parse({ active: "false" });
  assert.deepEqual(parsed, { active: false });
});
