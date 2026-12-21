const assert = require("node:assert/strict");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { publicProductListQuerySchema } = require("../src/validators/productValidators");

test("nested_subcategory accepts repeated and comma separated UUIDs with a subcategory", () => {
  const [a, b, s] = [randomUUID(), randomUUID(), randomUUID()];
  const parsed = publicProductListQuerySchema.parse({
    subcategory: s,
    nested_subcategory: [a, b],
  });
  assert.deepEqual(parsed.nested_subcategory, [a, b]);
  assert.deepEqual(
    publicProductListQuerySchema.parse({ subcategory: s, nested_subcategory: `${a},${b}` }).nested_subcategory,
    [a, b],
  );
});

test("nested_subcategory without any subcategory is rejected", () => {
  const result = publicProductListQuerySchema.safeParse({ nested_subcategory: randomUUID() });
  assert.equal(result.success, false);
  assert.match(result.error.issues[0].message, /Select a subcategory/);
});

test("nested_subcategory must be UUIDs", () => {
  const result = publicProductListQuerySchema.safeParse({
    subcategory: randomUUID(),
    nested_subcategory: "nope",
  });
  assert.equal(result.success, false);
});
