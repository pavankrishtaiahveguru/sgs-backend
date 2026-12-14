const bcrypt = require("bcryptjs");
const pool = require("../config/database");
const { env } = require("../config/env");
const { seedCategoryRecords } = require("./categorySeedData");

async function seed() {
  if (env.nodeEnv !== "development") {
    throw new Error("Development seed data can only be applied when NODE_ENV=development.");
  }
  if (!env.adminEmail || !env.adminPassword) {
    throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD in .env before seeding.");
  }
  if (env.adminPassword.length < 8) {
    throw new Error("ADMIN_PASSWORD must contain at least 8 characters.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const passwordHash = await bcrypt.hash(env.adminPassword, 12);
    await client.query(
      `INSERT INTO admins (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'admin')
       ON CONFLICT (email) DO UPDATE
       SET name = EXCLUDED.name,
           password_hash = EXCLUDED.password_hash,
           role = 'admin',
           status = 'active',
           updated_at = NOW()`,
      ["Shringar Store Admin", env.adminEmail.toLowerCase(), passwordHash],
    );

    const categoryIds = await seedCategoryRecords(client);

    const cosmeticsId = categoryIds.get("cosmetics");
    const { rows: subcategoryRows } = await client.query(
      `INSERT INTO subcategories (category_id, name, slug, display_order)
       VALUES ($1, 'Demo Skincare', 'demo-skincare', 0)
       ON CONFLICT (category_id, slug) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [cosmeticsId],
    );
    const { rows: productRows } = await client.query(
      `INSERT INTO products
         (name, slug, sku, short_description, category_id, subcategory_id, price, original_price, featured)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)
       ON CONFLICT (slug) DO NOTHING
       RETURNING id`,
      [
        "Development Sample Product",
        "development-sample-product",
        "DS001",
        "Sample catalog item for local development only.",
        cosmeticsId,
        subcategoryRows[0].id,
        199,
        249,
      ],
    );
    let productId = productRows[0]?.id;
    if (!productId) {
      const existing = await client.query(
        "SELECT id FROM products WHERE slug = $1",
        ["development-sample-product"],
      );
      productId = existing.rows[0].id;
    }

    const { rows: variantRows } = await client.query(
      `INSERT INTO product_variants (product_id, variant_name, sku, price, stock)
       VALUES ($1, 'Default', 'DEMO-SAMPLE-001-DEFAULT', 199, 25)
       ON CONFLICT (sku) DO UPDATE SET product_id = EXCLUDED.product_id
       RETURNING id`,
      [productId],
    );
    await client.query(
      `INSERT INTO inventory (variant_id, low_stock_threshold)
       VALUES ($1, 5)
       ON CONFLICT (variant_id) DO NOTHING`,
      [variantRows[0].id],
    );
    await client.query(
      `INSERT INTO inventory_transactions
         (variant_id, transaction_type, quantity, stock_before, stock_after, note)
       SELECT $1, 'STOCK_IN', 25, 0, 25, 'Initial development sample stock'
       WHERE NOT EXISTS (
         SELECT 1 FROM inventory_transactions
         WHERE variant_id = $1 AND note = 'Initial development sample stock'
       )`,
      [variantRows[0].id],
    );
    await client.query(
      `INSERT INTO coupons
         (code, description, discount_type, discount_value, minimum_order_amount, active)
       VALUES ('DEMO10', 'Development-only sample coupon', 'percentage', 10, 0, TRUE)
       ON CONFLICT (code) DO NOTHING`,
    );
    const { rows: userRows } = await client.query(
      `INSERT INTO users (name, email, mobile)
       VALUES ('Development Demo Customer', 'demo.customer@sgs.local', '+910000000000')
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
    );

    await client.query("COMMIT");
    console.info("Development seed data was applied.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

seed().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
