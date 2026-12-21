const pool = require("../config/database");
const AppError = require("../utils/appError");

// Serialises every capacity-changing write for one category (insert, or a
// banner moving into it) for the duration of the surrounding transaction.
async function lockCategoryBanners(client, categoryId) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`hero_banners:category:${categoryId}`],
  );
}

async function assertCategoryCapacity(client, categoryId, max, excludeId = null) {
  const { rows } = await client.query(
    `SELECT COUNT(*)::INTEGER AS count
     FROM hero_banners
     WHERE type = 'CATEGORY'
       AND category_id = $1
       AND ($2::UUID IS NULL OR id <> $2)`,
    [categoryId, excludeId],
  );
  if (rows[0].count >= max) {
    throw new AppError(
      `Maximum ${max} banners are allowed for this category.`,
      409,
    );
  }
}

function formatBanner(row) {
  return {
    ...row,
    status: row.active ? "ACTIVE" : "INACTIVE",
  };
}

async function getAll() {
  const { rows } = await pool.query(
    `SELECT b.id, b.eyebrow, b.title, b.highlight, b.description,
            b.desktop_image, b.mobile_image,
            b.alt_text, b.type, b.category_id, b.position, b.display_order,
            b.active, b.created_at, b.updated_at, c.name AS category_name
     FROM hero_banners b
     LEFT JOIN categories c ON c.id = b.category_id
     ORDER BY
       CASE WHEN b.type = 'HOME' THEN 0 ELSE 1 END,
       b.category_id NULLS FIRST,
       b.position ASC,
       b.created_at ASC`,
  );
  return rows.map(formatBanner);
}

async function getById(id) {
  const { rows } = await pool.query(
    `SELECT b.id, b.eyebrow, b.title, b.highlight, b.description,
            b.desktop_image, b.mobile_image,
            b.alt_text, b.type, b.category_id, b.position, b.display_order,
            b.active, b.created_at, b.updated_at, c.name AS category_name
     FROM hero_banners b
     LEFT JOIN categories c ON c.id = b.category_id
     WHERE b.id = $1
     LIMIT 1`,
    [id],
  );
  return rows[0] ? formatBanner(rows[0]) : null;
}

async function getCategory(id) {
  const { rows } = await pool.query(
    "SELECT id, name, slug, active FROM categories WHERE id = $1",
    [id],
  );
  return rows[0] || null;
}

async function countInGroup(type, categoryId = null, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::INTEGER AS count
     FROM hero_banners
     WHERE type = $1
       AND ($2::UUID IS NULL OR category_id = $2)
       AND ($3::UUID IS NULL OR id <> $3)`,
    [type, categoryId, excludeId],
  );
  return rows[0].count;
}

async function positionExists(type, categoryId, position, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT id FROM hero_banners
     WHERE type = $1
       AND (($1 = 'HOME' AND category_id IS NULL)
            OR ($1 = 'CATEGORY' AND category_id = $2))
       AND position = $3
       AND ($4::UUID IS NULL OR id <> $4)
     LIMIT 1`,
    [type, categoryId, position, excludeId],
  );
  return Boolean(rows[0]);
}

async function insertBanner(runner, fields) {
  const { rows } = await runner.query(
    `INSERT INTO hero_banners (
       eyebrow, title, highlight, description, desktop_image, mobile_image,
       alt_text, type, category_id,
       position, display_order, active
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11)
     RETURNING id`,
    [
      fields.eyebrow,
      fields.title,
      fields.highlight,
      fields.description,
      fields.desktop_image,
      fields.mobile_image,
      fields.alt_text,
      fields.type,
      fields.category_id,
      fields.position,
      fields.active,
    ],
  );
  return rows[0].id;
}

// `maxPerCategory` makes the category limit authoritative: the count and the
// insert run in one transaction under a per-category lock, so concurrent
// requests cannot both pass the check.
async function createBanner(fields, { maxPerCategory = null } = {}) {
  if (fields.type !== "CATEGORY" || !maxPerCategory) {
    return getById(await insertBanner(pool, fields));
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockCategoryBanners(client, fields.category_id);
    await assertCategoryCapacity(client, fields.category_id, maxPerCategory);
    const id = await insertBanner(client, fields);
    await client.query("COMMIT");
    return getById(id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// `capacityCheck` ({ categoryId, max }) is passed only when the banner is
// entering a category (new category, or HOME -> CATEGORY). The banner itself is
// excluded from the count, so ordinary edits of a full category are unaffected.
async function updateBanner(id, fields, { capacityCheck = null } = {}) {
  if (capacityCheck) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockCategoryBanners(client, capacityCheck.categoryId);
      await assertCategoryCapacity(
        client,
        capacityCheck.categoryId,
        capacityCheck.max,
        id,
      );
      const updated = await runUpdate(client, id, fields);
      await client.query("COMMIT");
      return updated ? getById(id) : null;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  const updated = await runUpdate(pool, id, fields);
  return updated ? getById(id) : null;
}

async function runUpdate(runner, id, fields) {
  const entries = Object.entries(fields);
  if (!entries.length) return true;
  const setClauses = entries.map((entry, index) => `${entry[0]} = $${index + 1}`);
  const values = entries.map((entry) => entry[1]);
  if (Object.hasOwn(fields, "position")) {
    setClauses.push(`display_order = $${values.length + 1}`);
    values.push(fields.position);
  }
  values.push(id);
  const { rowCount } = await runner.query(
    `UPDATE hero_banners
     SET ${setClauses.join(", ")}, updated_at = NOW()
     WHERE id = $${values.length}
     RETURNING id`,
    values,
  );
  return rowCount > 0;
}

async function deleteAndReindex(id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT * FROM hero_banners WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!found.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    const banner = found.rows[0];
    await client.query("DELETE FROM hero_banners WHERE id = $1", [id]);

    if (banner.type === "HOME") {
      await client.query(
        `WITH ordered AS (
           SELECT id, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC) AS next_position
           FROM hero_banners WHERE type = 'HOME'
         )
         UPDATE hero_banners b
         SET position = ordered.next_position,
             display_order = ordered.next_position,
             updated_at = NOW()
         FROM ordered WHERE b.id = ordered.id`,
      );
    } else {
      await client.query(
        `WITH ordered AS (
           SELECT id, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC) AS next_position
           FROM hero_banners
           WHERE type = 'CATEGORY' AND category_id = $1
         )
         UPDATE hero_banners b
         SET position = ordered.next_position,
             display_order = ordered.next_position,
             updated_at = NOW()
         FROM ordered WHERE b.id = ordered.id`,
        [banner.category_id],
      );
    }
    await client.query("COMMIT");
    return banner;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Positions are protected by NON-deferrable unique indexes and by CHECK
// constraints that only allow positions 1-6 (HOME) / 1-4 (CATEGORY), so rows
// cannot be parked on a spare position and a plain UPDATE fails with 23505 as
// soon as two banners swap. Instead the rows that actually move are lifted into
// a transaction-local temp table (every column, same ids, images and active
// flag) and re-inserted at their new positions. Nothing is visible to other
// transactions until COMMIT, and the unique indexes are never weakened.
async function reorder(type, categoryId, items) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Same lock key as create/update, so reorders and capacity checks serialize.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [type === "HOME" ? "hero_banners:home" : `hero_banners:category:${categoryId}`],
    );
    const ids = items.map((item) => item.id);
    const existing = await client.query(
      `SELECT id, position FROM hero_banners
       WHERE type = $1
         AND (($1 = 'HOME' AND category_id IS NULL)
              OR ($1 = 'CATEGORY' AND category_id = $2))
         AND id = ANY($3::UUID[])
       FOR UPDATE`,
      [type, categoryId, ids],
    );
    if (existing.rowCount !== ids.length) {
      await client.query("ROLLBACK");
      return null;
    }
    const current = new Map(existing.rows.map((row) => [row.id, row.position]));
    const moved = items.filter((item) => current.get(item.id) !== item.position);
    if (moved.length > 0) {
      await client.query(
        "CREATE TEMP TABLE banner_reorder_tmp (LIKE hero_banners) ON COMMIT DROP",
      );
      await client.query(
        `WITH lifted AS (
           DELETE FROM hero_banners WHERE id = ANY($1::UUID[]) RETURNING *
         )
         INSERT INTO banner_reorder_tmp SELECT * FROM lifted`,
        [moved.map((item) => item.id)],
      );
      await client.query(
        `UPDATE banner_reorder_tmp AS t
         SET position = changes.position,
             display_order = changes.position,
             updated_at = NOW()
         FROM UNNEST($1::UUID[], $2::INTEGER[]) AS changes(id, position)
         WHERE t.id = changes.id`,
        [moved.map((item) => item.id), moved.map((item) => item.position)],
      );
      await client.query("INSERT INTO hero_banners SELECT * FROM banner_reorder_tmp");
    }
    await client.query("COMMIT");
    return getAll();
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getVisibleHome() {
  const { rows } = await pool.query(
    `SELECT b.id, b.type, b.position, b.desktop_image, b.mobile_image, b.alt_text,
            b.eyebrow, b.title, b.highlight, b.description, b.active
     FROM hero_banners b
     WHERE b.type = 'HOME'
       AND b.active = TRUE
     ORDER BY b.position ASC
     LIMIT 6`,
  );
  return rows;
}

async function getVisibleCategory(categoryId) {
  const { rows } = await pool.query(
    `SELECT id, type, category_id, position, desktop_image, mobile_image, alt_text,
            eyebrow, title, highlight, description, active
     FROM hero_banners
     WHERE type = 'CATEGORY'
       AND category_id = $1
       AND active = TRUE
     ORDER BY position ASC
     LIMIT 4`,
    [categoryId],
  );
  return rows;
}

module.exports = {
  getAll,
  getById,
  getCategory,
  countInGroup,
  positionExists,
  createBanner,
  updateBanner,
  deleteAndReindex,
  reorder,
  getVisibleHome,
  getVisibleCategory,
};
