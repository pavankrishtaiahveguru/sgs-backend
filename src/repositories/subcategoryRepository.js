const pool = require("../config/database");

const SUBCATEGORY_COLUMNS = `
  s.id,
  s.category_id,
  c.name AS category_name,
  s.name,
  s.slug,
  s.description,
  s.image,
  s.display_order,
  s.active,
  s.created_at,
  s.updated_at
`;

async function getAllSubcategories(categoryId = null) {
  const values = categoryId ? [categoryId] : [];
  const categoryFilter = categoryId ? "WHERE s.category_id = $1" : "";
  const { rows } = await pool.query(
    `SELECT ${SUBCATEGORY_COLUMNS}
     FROM subcategories s
     JOIN categories c ON c.id = s.category_id
     ${categoryFilter}
     ORDER BY c.display_order ASC, s.display_order ASC, s.name ASC`,
    values,
  );
  return rows;
}

async function getActiveSubcategoriesByCategoryId(categoryId) {
  const { rows } = await pool.query(
    `SELECT id, category_id, name, slug, description, image,
            display_order, active, created_at, updated_at
     FROM subcategories
     WHERE category_id = $1 AND active = TRUE
     ORDER BY display_order ASC, name ASC`,
    [categoryId],
  );
  return rows;
}

async function getSubcategoryById(id) {
  const { rows } = await pool.query(
    `SELECT ${SUBCATEGORY_COLUMNS}
     FROM subcategories s
     JOIN categories c ON c.id = s.category_id
     WHERE s.id = $1
     LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

async function categoryExists(id) {
  const { rowCount } = await pool.query(
    "SELECT id FROM categories WHERE id = $1",
    [id],
  );
  return rowCount > 0;
}

async function findDuplicateName(categoryId, name, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT id
     FROM subcategories
     WHERE category_id = $1
       AND LOWER(name) = LOWER($2)
       AND ($3::UUID IS NULL OR id <> $3)
     LIMIT 1`,
    [categoryId, name, excludeId],
  );
  return rows[0] || null;
}

async function findDuplicateSlug(categoryId, slug, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT id
     FROM subcategories
     WHERE category_id = $1
       AND slug = $2
       AND ($3::UUID IS NULL OR id <> $3)
     LIMIT 1`,
    [categoryId, slug, excludeId],
  );
  return rows[0] || null;
}

async function createSubcategory({
  id,
  category_id,
  name,
  slug,
  description,
  image,
  display_order,
  active,
}) {
  const { rows } = await pool.query(
    `INSERT INTO subcategories (
       id, category_id, name, slug, description, image, display_order, active
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      id,
      category_id,
      name,
      slug,
      description,
      image,
      display_order,
      active,
    ],
  );
  return getSubcategoryById(rows[0].id);
}

async function updateSubcategory(
  id,
  {
    category_id,
    name,
    slug,
    description,
    image,
    display_order,
    active,
  },
) {
  const { rowCount } = await pool.query(
    `UPDATE subcategories
     SET category_id = $1,
         name = $2,
         slug = $3,
         description = $4,
         image = $5,
         display_order = $6,
         active = $7,
         updated_at = NOW()
     WHERE id = $8`,
    [
      category_id,
      name,
      slug,
      description,
      image,
      display_order,
      active,
      id,
    ],
  );
  return rowCount ? getSubcategoryById(id) : null;
}

async function countProductsForSubcategory(id) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::INTEGER AS products_count FROM products WHERE subcategory_id = $1",
    [id],
  );
  return rows[0].products_count;
}

async function deleteSubcategoryIfUnused(id) {
  const { rows } = await pool.query(
    `DELETE FROM subcategories s
     WHERE s.id = $1
       AND NOT EXISTS (
         SELECT 1 FROM products p WHERE p.subcategory_id = s.id
       )
     RETURNING s.id`,
    [id],
  );
  return rows[0] || null;
}

async function reorderSubcategories(items) {
  const client = await pool.connect();
  const ids = items.map((item) => item.id);
  const displayOrders = items.map((item) => item.display_order);

  try {
    await client.query("BEGIN");
    const existing = await client.query(
      "SELECT id FROM subcategories WHERE id = ANY($1::UUID[]) FOR UPDATE",
      [ids],
    );
    if (existing.rowCount !== ids.length) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query(
      `UPDATE subcategories AS s
       SET display_order = changes.display_order,
           updated_at = NOW()
       FROM UNNEST($1::UUID[], $2::INTEGER[]) AS changes(id, display_order)
       WHERE s.id = changes.id`,
      [ids, displayOrders],
    );
    const { rows } = await client.query(
      `SELECT ${SUBCATEGORY_COLUMNS}
       FROM subcategories s
       JOIN categories c ON c.id = s.category_id
       WHERE s.id = ANY($1::UUID[])
       ORDER BY c.display_order ASC, s.display_order ASC, s.name ASC`,
      [ids],
    );
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  getAllSubcategories,
  getActiveSubcategoriesByCategoryId,
  getSubcategoryById,
  categoryExists,
  findDuplicateName,
  findDuplicateSlug,
  createSubcategory,
  updateSubcategory,
  countProductsForSubcategory,
  deleteSubcategoryIfUnused,
  reorderSubcategories,
};
