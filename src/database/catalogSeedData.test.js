const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  categories,
  categoryImages,
  subcategories,
  products,
} = require("./catalogSeedData");

describe("sample catalog seed data", () => {
  it("covers all six store categories with at least twelve subcategories", () => {
    assert.equal(categories.length, 6);
    assert.ok(subcategories.length >= 12);

    for (const category of categories) {
      assert.ok(
        subcategories.filter((subcategory) => subcategory.categorySlug === category.slug)
          .length >= 2,
        `${category.slug} should have at least two sample subcategories`,
      );
    }
  });

  it("defines 24 products with unique five-character uppercase SKUs", () => {
    assert.equal(products.length, 24);
    assert.equal(new Set(products.map((product) => product.slug)).size, products.length);
    assert.equal(new Set(products.map((product) => product.sku)).size, products.length);
    assert.ok(products.every((product) => /^[A-Z0-9]{5}$/.test(product.sku)));
    assert.ok(
      products.every((product) =>
        subcategories.some(
          (subcategory) =>
            subcategory.categorySlug === product.categorySlug &&
            subcategory.slug === product.subcategorySlug,
        ),
      ),
    );
  });

  it("references only the reviewed local image assets", () => {
    assert.deepEqual(Object.keys(categoryImages).sort(), [
      "cosmetics",
      "general-store",
      "imitation-jewellery",
    ]);
    assert.equal(
      products.filter((product) => product.imageSource).length,
      1,
    );
    assert.ok(
      [...Object.values(categoryImages), ...products.map((product) => product.imageSource).filter(Boolean)]
        .every((source) => !/^https?:\/\//i.test(source)),
    );
  });
});
