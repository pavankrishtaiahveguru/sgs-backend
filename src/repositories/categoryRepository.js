const pool = require("../config/database");
const {
  publicProductVisibilitySql,
  availableProductSql,
} = require("./productRepository");

// Admin view: every product row in the category, active or not.
const CATEGORY_COLUMNS = `
  c.id,
  c.name,
  c.slug,
  c.description,
  c.image,
  c.display_order,
  c.active,
  c.created_at,
  c.updated_at,
  COUNT(p.id)::INTEGER AS products_count
`;

// Storefront view: counts follow the exact visibility and stock rules the
// public product list uses (active product, active category, active
// subcategory; stock/variant availability via availableProductSql).
// Requires the `p` (products) and `s` (subcategories) joins below.
const PUBLIC_CATEGORY_COLUMNS = `
  c.id,
  c.name,
  c.slug,
  c.description,
  c.image,
  c.display_order,
  c.active,
  c.created_at,
  c.updated_at,
  (COUNT(p.id) FILTER (WHERE ${publicProductVisibilitySql}))::INTEGER AS products_count,
  (COUNT(p.id) FILTER (
    WHERE (${publicProductVisibilitySql}) AND (${availableProductSql})
  ))::INTEGER AS available_products_count
`;
const PUBLIC_PRODUCT_JOINS = `
     LEFT JOIN products p ON p.category_id = c.id
     LEFT JOIN subcategories s ON s.id = p.subcategory_id`;

async function getAllCategories() {
  const { rows } = await pool.query(
    `SELECT ${CATEGORY_COLUMNS}
     FROM categories c
     LEFT JOIN products p ON p.category_id = c.id
     GROUP BY c.id
     ORDER BY c.display_order ASC, c.created_at DESC`,
  );
  return rows;
}

async function getActiveCategories() {
  const { rows } = await pool.query(
    `SELECT ${PUBLIC_CATEGORY_COLUMNS}
     FROM categories c${PUBLIC_PRODUCT_JOINS}
     WHERE c.active = TRUE
     GROUP BY c.id
     ORDER BY c.display_order ASC, c.created_at DESC`,
  );
  return rows;
}

async function getCategoryById(id, { activeOnly = false } = {}) {
  const { rows } = await pool.query(
    `SELECT ${activeOnly ? PUBLIC_CATEGORY_COLUMNS : CATEGORY_COLUMNS}
     FROM categories c${PUBLIC_PRODUCT_JOINS}
     WHERE c.id = $1 AND ($2::BOOLEAN = FALSE OR c.active = TRUE)
     GROUP BY c.id
     LIMIT 1`,
    [id, activeOnly],
  );
  return rows[0] || null;
}

async function getCategoryBySlug(slug, { activeOnly = false, excludeId = null } = {}) {
  const { rows } = await pool.query(
    `SELECT ${activeOnly ? PUBLIC_CATEGORY_COLUMNS : CATEGORY_COLUMNS}
     FROM categories c${PUBLIC_PRODUCT_JOINS}
     WHERE c.slug = $1
       AND ($2::BOOLEAN = FALSE OR c.active = TRUE)
       AND ($3::UUID IS NULL OR c.id <> $3)
     GROUP BY c.id
     LIMIT 1`,
    [slug, activeOnly, excludeId],
  );
  return rows[0] || null;
}

async function createCategory({ id, name, slug, description, image, display_order, active }) {
  const { rows } = await pool.query(
    `INSERT INTO categories (id, name, slug, description, image, display_order, active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, name, slug, description, image, display_order, active, created_at, updated_at`,
    [id, name, slug, description, image, display_order, active],
  );
  return { ...rows[0], products_count: 0 };
}

async function updateCategory(id, { name, slug, description, image, display_order, active }) {
  const { rows } = await pool.query(
    `UPDATE categories
     SET name = $1,
         slug = $2,
         description = $3,
         image = $4,
         display_order = $5,
         active = $6,
         updated_at = NOW()
     WHERE id = $7
     RETURNING id, name, slug, description, image, display_order, active, created_at, updated_at`,
    [name, slug, description, image, display_order, active, id],
  );
  if (!rows[0]) return null;

  const category = await getCategoryById(id);
  return category || { ...rows[0], products_count: 0 };
}

async function updateCategoryStatus(id, active) {
  const { rows } = await pool.query(
    `UPDATE categories
     SET active = $1, updated_at = NOW()
     WHERE id = $2
     RETURNING id, name, slug, description, image, display_order, active, created_at, updated_at`,
    [active, id],
  );
  if (!rows[0]) return null;
  return (await getCategoryById(id)) || { ...rows[0], products_count: 0 };
}

async function updateCategoryOrder(id, displayOrder) {
  const { rows } = await pool.query(
    `UPDATE categories
     SET display_order = $1, updated_at = NOW()
     WHERE id = $2
     RETURNING id, name, slug, description, image, display_order, active, created_at, updated_at`,
    [displayOrder, id],
  );
  if (!rows[0]) return null;
  return (await getCategoryById(id)) || { ...rows[0], products_count: 0 };
}

async function getCategoryUsageCounts(id) {
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*)::INTEGER FROM subcategories WHERE category_id = $1) AS subcategories_count,
       (SELECT COUNT(*)::INTEGER FROM products WHERE category_id = $1) AS products_count`,
    [id],
  );
  return rows[0];
}

async function deleteCategoryIfUnused(id) {
  const { rows } = await pool.query(
    `DELETE FROM categories c
     WHERE c.id = $1
       AND NOT EXISTS (SELECT 1 FROM subcategories s WHERE s.category_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM products p WHERE p.category_id = c.id)
     RETURNING c.id, c.image`,
    [id],
  );
  return rows[0] || null;
}

module.exports = {
  getAllCategories,
  getActiveCategories,
  getCategoryById,
  getCategoryBySlug,
  createCategory,
  updateCategory,
  updateCategoryStatus,
  updateCategoryOrder,
  getCategoryUsageCounts,
  deleteCategoryIfUnused,
};
