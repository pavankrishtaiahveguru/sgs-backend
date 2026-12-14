const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const pool = require("../config/database");
const storageService = require("../services/storageService");
const {
  categories,
  categoryImages,
  subcategories,
  products,
} = require("./catalogSeedData");

const projectRoot = path.resolve(__dirname, "../../..");
const publicDirectory = path.join(projectRoot, "sgs-frontend", "public");
const categoryImagePlaceholder = "/images/product.png";
function assertSeedData() {
  const slugs = new Set();
  const skus = new Set();
  const subcategoryKeys = new Set();
  if (categories.length !== 6 || subcategories.length < 12 || products.length < 24) {
    throw new Error(
      "Catalog seed data must contain all six categories, at least 12 subcategories, and at least 24 products.",
    );
  }

  for (const subcategory of subcategories) {
    const key = `${subcategory.categorySlug}:${subcategory.slug}`;
    if (subcategoryKeys.has(key)) {
      throw new Error(`Duplicate seed subcategory slug: ${key}`);
    }
    subcategoryKeys.add(key);
  }

  for (const product of products) {
    if (!/^[A-Z0-9]{5}$/.test(product.sku)) {
      throw new Error(`Seed SKU must be exactly five uppercase alphanumeric characters: ${product.sku}`);
    }
    if (slugs.has(product.slug)) {
      throw new Error(`Duplicate seed product slug: ${product.slug}`);
    }
    if (skus.has(product.sku)) {
      throw new Error(`Duplicate seed product SKU: ${product.sku}`);
    }
    if (!subcategoryKeys.has(`${product.categorySlug}:${product.subcategorySlug}`)) {
      throw new Error(`Seed product references an unknown subcategory: ${product.slug}`);
    }
    slugs.add(product.slug);
    skus.add(product.sku);
  }
}

function getImageFormat(buffer) {
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { extension: ".png", mimetype: "image/png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { extension: ".jpg", mimetype: "image/jpeg" };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { extension: ".webp", mimetype: "image/webp" };
  }
  throw new Error("Local catalog image is not a supported JPG, PNG, or WebP file.");
}

async function loadLocalImage(source) {
  const imagePath = path.resolve(publicDirectory, source);
  const relativePath = path.relative(publicDirectory, imagePath);
  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`Image source must be inside the frontend public directory: ${source}`);
  }

  const buffer = await fs.readFile(imagePath);
  const { extension, mimetype } = getImageFormat(buffer);
  return {
    originalname: `${path.basename(imagePath, path.extname(imagePath))}${extension}`,
    mimetype,
    size: buffer.length,
    buffer,
  };
}

function registerUploadedImage(uploads, url, deleteImage) {
  uploads.push({ url, deleteImage });
}

async function removeUploadedImages(uploads) {
  for (const upload of uploads.reverse()) {
    try {
      await upload.deleteImage(upload.url);
    } catch (error) {
      storageService.reportCleanupFailure("Catalog seed rollback", error);
    }
  }
}

async function seedCategories(client, uploads) {
  for (const category of categories) {
    await client.query(
      `INSERT INTO categories
         (name, slug, description, image, display_order, active)
       VALUES ($1, $2, $3, NULL, $4, TRUE)
       ON CONFLICT (slug) DO NOTHING`,
      [
        category.name,
        category.slug,
        category.description,
        category.displayOrder,
      ],
    );
  }

  const { rows } = await client.query(
    `SELECT id, slug, image
     FROM categories
     WHERE slug = ANY($1::TEXT[])
     FOR UPDATE`,
    [categories.map((category) => category.slug)],
  );
  const categoryBySlug = new Map(rows.map((category) => [category.slug, category]));
  if (categoryBySlug.size !== categories.length) {
    throw new Error("One or more required catalogue categories could not be found.");
  }

  for (const category of categories) {
    const existing = categoryBySlug.get(category.slug);
    const source = categoryImages[category.slug];
    if (source && (!existing.image || existing.image === categoryImagePlaceholder)) {
      const file = await loadLocalImage(source);
      const imageUrl = await storageService.uploadCategoryImage({
        categoryId: existing.id,
        file,
      });
      registerUploadedImage(uploads, imageUrl, storageService.deleteCategoryImage);
      await client.query(
        `UPDATE categories
         SET image = $1, updated_at = NOW()
         WHERE id = $2
           AND (image IS NULL OR image = '' OR image = $3)`,
        [imageUrl, existing.id, categoryImagePlaceholder],
      );
      existing.image = imageUrl;
    } else if (!source && existing.image === categoryImagePlaceholder) {
      await client.query(
        `UPDATE categories
         SET image = NULL, updated_at = NOW()
         WHERE id = $1 AND image = $2`,
        [existing.id, categoryImagePlaceholder],
      );
      existing.image = null;
    }
  }

  return categoryBySlug;
}

async function seedSubcategories(client, categoryBySlug) {
  const subcategoryIds = new Map();
  for (const subcategory of subcategories) {
    const category = categoryBySlug.get(subcategory.categorySlug);
    await client.query(
      `INSERT INTO subcategories (
         category_id, name, slug, description, image, display_order, active
       )
       VALUES ($1, $2, $3, $4, NULL, $5, TRUE)
       ON CONFLICT (category_id, slug) DO NOTHING`,
      [
        category.id,
        subcategory.name,
        subcategory.slug,
        subcategory.description,
        subcategory.displayOrder,
      ],
    );

    const { rows } = await client.query(
      `SELECT id
       FROM subcategories
       WHERE category_id = $1 AND slug = $2
       FOR UPDATE`,
      [category.id, subcategory.slug],
    );
    if (!rows[0]) {
      throw new Error(`Unable to retrieve seeded subcategory ${subcategory.slug}.`);
    }
    subcategoryIds.set(
      `${subcategory.categorySlug}:${subcategory.slug}`,
      rows[0].id,
    );
  }
  return subcategoryIds;
}

async function skuExists(client, sku) {
  const { rowCount } = await client.query(
    `SELECT sku FROM products WHERE sku = $1
     UNION ALL
     SELECT sku FROM product_variants WHERE sku = $1
     LIMIT 1`,
    [sku],
  );
  return rowCount > 0;
}

async function seedProducts(client, categoryBySlug, subcategoryIds, uploads) {
  let inserted = 0;
  let skipped = 0;

  for (const product of products) {
    const existingProduct = await client.query(
      "SELECT id FROM products WHERE slug = $1 FOR UPDATE",
      [product.slug],
    );
    if (existingProduct.rowCount) {
      skipped += 1;
      console.warn(
        `Preserving existing product with seed slug ${product.slug}; no fields were changed.`,
      );
      continue;
    }
    if (await skuExists(client, product.sku)) {
      throw new Error(`Seed SKU ${product.sku} is already assigned to another record.`);
    }

    const id = randomUUID();
    const category = categoryBySlug.get(product.categorySlug);
    const subcategoryId = subcategoryIds.get(
      `${product.categorySlug}:${product.subcategorySlug}`,
    );
    const result = await client.query(
      `INSERT INTO products (
         id, name, slug, sku, description, short_description, category_id,
         subcategory_id, price, original_price, discount, featured, popular,
         bestseller, is_new, sale, active, stock, badges, display_order
       )
       VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, FALSE, FALSE,
         FALSE, FALSE, $12, FALSE, $13, '[]'::JSONB, $14
       )
       RETURNING id`,
      [
        id,
        product.name,
        product.slug,
        product.sku,
        product.description,
        product.shortDescription,
        category.id,
        subcategoryId,
        product.price,
        product.originalPrice,
        product.discount,
        product.discount > 0,
        product.stock,
        product.displayOrder,
      ],
    );

    if (product.imageSource) {
      const file = await loadLocalImage(product.imageSource);
      const imageUrl = await storageService.uploadProductImage({
        productId: result.rows[0].id,
        file,
      });
      registerUploadedImage(uploads, imageUrl, storageService.deleteProductImage);
      await client.query(
        `INSERT INTO product_images (
           product_id, image_url, alt_text, display_order, is_primary
         )
         VALUES ($1, $2, $3, 1, TRUE)`,
        [result.rows[0].id, imageUrl, product.imageAlt || product.name],
      );
    }
    inserted += 1;
  }

  return { inserted, skipped };
}

async function seedCatalog() {
  assertSeedData();
  const client = await pool.connect();
  const uploads = [];
  let committed = false;
  try {
    await client.query("BEGIN");
    const categoryBySlug = await seedCategories(client, uploads);
    const subcategoryIds = await seedSubcategories(client, categoryBySlug);
    const productCounts = await seedProducts(
      client,
      categoryBySlug,
      subcategoryIds,
      uploads,
    );
    await client.query("COMMIT");
    committed = true;
    console.info(
      `Catalog seed complete: ${categories.length} categories checked, ${subcategories.length} subcategories checked, ${productCounts.inserted} products inserted, ${productCounts.skipped} existing products preserved.`,
    );
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    if (!committed) await removeUploadedImages(uploads);
    await pool.end();
  }
}

seedCatalog().catch((error) => {
  console.error(`Catalog seed failed: ${error.message}`);
  process.exitCode = 1;
});
