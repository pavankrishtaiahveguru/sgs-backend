const { test } = require("node:test");
const assert = require("node:assert/strict");
const { MAX_IMAGE_SIZE_BYTES, validateImageFile } = require("../src/utils/imageValidation");

const signatures = {
  jpg: {
    originalname: "category.jpg",
    mimetype: "image/jpeg",
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  },
  jpeg: {
    originalname: "category.jpeg",
    mimetype: "image/jpeg",
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  },
  png: {
    originalname: "category.png",
    mimetype: "image/png",
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
  webp: {
    originalname: "category.webp",
    mimetype: "image/webp",
    buffer: Buffer.from("RIFF0000WEBP"),
  },
};

for (const [type, file] of Object.entries(signatures)) {
  test(`accepts a valid ${type.toUpperCase()} image signature`, () => {
    assert.doesNotThrow(() => validateImageFile({ ...file, size: file.buffer.length }));
  });
}

test("rejects unsupported image types", () => {
  assert.throws(
    () =>
      validateImageFile({
        originalname: "category.gif",
        mimetype: "image/gif",
        size: 10,
        buffer: Buffer.from("GIF89a"),
      }),
    { statusCode: 400 },
  );
});

test("rejects files whose signature does not match their declared image type", () => {
  assert.throws(
    () =>
      validateImageFile({
        originalname: "category.jpg",
        mimetype: "image/jpeg",
        size: 8,
        buffer: Buffer.from("<svg></svg>"),
      }),
    { statusCode: 400 },
  );
});

test("rejects image files larger than the configured maximum", () => {
  assert.throws(
    () =>
      validateImageFile({
        ...signatures.png,
        size: MAX_IMAGE_SIZE_BYTES + 1,
      }),
    { statusCode: 400 },
  );
});
