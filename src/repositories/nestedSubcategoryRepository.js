const pool = require("../config/database");

const NESTED_COLUMNS = `
  n.id,
  n.subcategory_id,
  s.name AS subcategory_name,
  s.slug AS subcategory_slug,
  s.category_id,
  c.name AS category_name,
  c.slug AS category_slug,
  n.name,
  n.slug,
  n.description,
  n.image,
  n.display_order,
  n.active,
  n.created_at,
  n.updated_at
`;

const NESTED_FROM = `
  FROM nested_subcategories n
  JOIN subcategories s ON s.id = n.subcategory_id
  JOIN categories c ON c.id = s.category_id
`;

async function getAllNestedSubcategories({
  categoryId = null,
  subcategoryId = null,
} = {}) {
  const { rows } = await pool.query(
    `SELECT ${NESTED_COLUMNS}
     ${NESTED_FROM}
     WHERE ($1::UUID IS NULL OR s.category_id = $1)
       AND ($2::UUID IS NULL OR n.subcategory_id = $2)
     ORDER BY c.display_order ASC, s.display_order ASC, n.display_order ASC, n.name ASC`,
    [categoryId, subcategoryId],
  );
  return rows;
}

// Storefront: active nested subcategories under active subcategories of an
// active category. Either filter may be omitted but at least one is expected.
async function getActiveNestedSubcategories({
  categoryId = null,
  subcategoryId = null,
} = {}) {
  const { rows } = await pool.query(
    `SELECT n.id, n.subcategory_id, n.name, n.slug, n.description, n.image,
            n.display_order
     ${NESTED_FROM}
     WHERE n.active = TRUE
       AND s.active = TRUE
       AND c.active = TRUE
       AND ($1::UUID IS NULL OR s.category_id = $1)
       AND ($2::UUID IS NULL OR n.subcategory_id = $2)
     ORDER BY n.display_order ASC, n.name ASC`,
    [categoryId, subcategoryId],
  );
  return rows;
}

async function getNestedSubcategoryById(id) {
  const { rows } = await pool.query(
    `SELECT ${NESTED_COLUMNS}
     ${NESTED_FROM}
     WHERE n.id = $1
     LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

async function getSubcategoryParent(subcategoryId) {
  const { rows } = await pool.query(
    "SELECT id, category_id FROM subcategories WHERE id = $1",
    [subcategoryId],
  );
  return rows[0] || null;
}

async function findDuplicateName(subcategoryId, name, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT id
     FROM nested_subcategories
     WHERE subcategory_id = $1
       AND LOWER(name) = LOWER($2)
       AND ($3::UUID IS NULL OR id <> $3)
     LIMIT 1`,
    [subcategoryId, name, excludeId],
  );
  return rows[0] || null;
}

async function findDuplicateSlug(subcategoryId, slug, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT id
     FROM nested_subcategories
     WHERE subcategory_id = $1
       AND slug = $2
       AND ($3::UUID IS NULL OR id <> $3)
     LIMIT 1`,
    [subcategoryId, slug, excludeId],
  );
  return rows[0] || null;
}

async function createNestedSubcategory({
  id,
  subcategory_id,
  name,
  slug,
  description,
  image,
  display_order,
  active,
}) {
  const { rows } = await pool.query(
    `INSERT INTO nested_subcategories (
       id, subcategory_id, name, slug, description, image, display_order, active
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [id, subcategory_id, name, slug, description, image, display_order, active],
  );
  return getNestedSubcategoryById(rows[0].id);
}

async function updateNestedSubcategory(
  id,
  { subcategory_id, name, slug, description, image, display_order, active },
) {
  const { rowCount } = await pool.query(
    `UPDATE nested_subcategories
     SET subcategory_id = $1,
         name = $2,
         slug = $3,
         description = $4,
         image = $5,
         display_order = $6,
         active = $7,
         updated_at = NOW()
     WHERE id = $8`,
    [subcategory_id, name, slug, description, image, display_order, active, id],
  );
  return rowCount ? getNestedSubcategoryById(id) : null;
}

async function countProductsForNestedSubcategory(id) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::INTEGER AS products_count FROM products WHERE nested_subcategory_id = $1",
    [id],
  );
  return rows[0].products_count;
}

async function deleteNestedSubcategoryIfUnused(id) {
  const { rows } = await pool.query(
    `DELETE FROM nested_subcategories n
     WHERE n.id = $1
       AND NOT EXISTS (
         SELECT 1 FROM products p WHERE p.nested_subcategory_id = n.id
       )
     RETURNING n.id`,
    [id],
  );
  return rows[0] || null;
}

async function reorderNestedSubcategories(items) {
  const client = await pool.connect();
  const ids = items.map((item) => item.id);
  const displayOrders = items.map((item) => item.display_order);

  try {
    await client.query("BEGIN");
    const existing = await client.query(
      "SELECT id FROM nested_subcategories WHERE id = ANY($1::UUID[]) FOR UPDATE",
      [ids],
    );
    if (existing.rowCount !== ids.length) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `UPDATE nested_subcategories AS n
       SET display_order = changes.display_order,
           updated_at = NOW()
       FROM UNNEST($1::UUID[], $2::INTEGER[]) AS changes(id, display_order)
       WHERE n.id = changes.id`,
      [ids, displayOrders],
    );
    const { rows } = await client.query(
      `SELECT ${NESTED_COLUMNS}
       ${NESTED_FROM}
       WHERE n.id = ANY($1::UUID[])
       ORDER BY c.display_order ASC, s.display_order ASC, n.display_order ASC, n.name ASC`,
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
  getAllNestedSubcategories,
  getActiveNestedSubcategories,
  getNestedSubcategoryById,
  getSubcategoryParent,
  findDuplicateName,
  findDuplicateSlug,
  createNestedSubcategory,
  updateNestedSubcategory,
  countProductsForNestedSubcategory,
  deleteNestedSubcategoryIfUnused,
  reorderNestedSubcategories,
};
