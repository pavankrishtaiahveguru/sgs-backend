const pool = require("../config/database");

function formatReel(row) {
  return {
    id: row.id,
    title: row.title,
    reel_url: row.url,
    category: row.category,
    thumbnail: row.thumbnail,
    position: row.position,
    active: row.active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function getAll() {
  const { rows } = await pool.query(
    `SELECT id, url, title, category, thumbnail, position,
            active, created_at, updated_at
     FROM instagram_reels
     ORDER BY position ASC, created_at ASC`,
  );
  return rows.map(formatReel);
}

async function getById(id) {
  const { rows } = await pool.query(
    `SELECT id, url, title, category, thumbnail, position,
            active, created_at, updated_at
     FROM instagram_reels
     WHERE id = $1
     LIMIT 1`,
    [id],
  );
  return rows[0] ? formatReel(rows[0]) : null;
}

async function positionExists(position, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT id FROM instagram_reels
     WHERE position = $1
       AND ($2::UUID IS NULL OR id <> $2)
     LIMIT 1`,
    [position, excludeId],
  );
  return Boolean(rows[0]);
}

async function createReel(fields) {
  const { rows } = await pool.query(
    `INSERT INTO instagram_reels (
       url, title, category, thumbnail, position, display_order, active
     )
     VALUES ($1,$2,$3,$4,$5,$5,$6)
     RETURNING id`,
    [
      fields.reel_url,
      fields.title,
      fields.category,
      fields.thumbnail,
      fields.position,
      fields.active,
    ],
  );
  return getById(rows[0].id);
}

async function updateReel(id, fields) {
  const entries = Object.entries(fields);
  if (!entries.length) return getById(id);
  const setClauses = entries.map((entry, index) => `${entry[0]} = $${index + 1}`);
  const values = entries.map((entry) => entry[1]);
  if (Object.hasOwn(fields, "position")) {
    setClauses.push(`display_order = $${values.length + 1}`);
    values.push(fields.position);
  }
  values.push(id);
  const { rowCount } = await pool.query(
    `UPDATE instagram_reels
     SET ${setClauses.join(", ")}, updated_at = NOW()
     WHERE id = $${values.length}
     RETURNING id`,
    values,
  );
  return rowCount ? getById(id) : null;
}

async function deleteAndReindex(id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT * FROM instagram_reels WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!found.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("DELETE FROM instagram_reels WHERE id = $1", [id]);
    await client.query(
      `WITH ordered AS (
         SELECT id, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC) AS next_position
         FROM instagram_reels
       )
       UPDATE instagram_reels r
       SET position = ordered.next_position,
           display_order = ordered.next_position,
           updated_at = NOW()
       FROM ordered
       WHERE r.id = ordered.id`,
    );
    await client.query("COMMIT");
    return found.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function reorderReels(items) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ids = items.map((item) => item.id);
    const existing = await client.query(
      "SELECT id FROM instagram_reels WHERE id = ANY($1::UUID[]) FOR UPDATE",
      [ids],
    );
    if (existing.rowCount !== ids.length) {
      await client.query("ROLLBACK");
      return null;
    }

    const offset = 100000;
    await client.query(
      `UPDATE instagram_reels AS r
       SET position = changes.position + $2,
           display_order = changes.position + $2
       FROM UNNEST($1::UUID[], $3::INTEGER[]) AS changes(id, position)
       WHERE r.id = changes.id`,
      [ids, offset, items.map((item) => item.position)],
    );
    await client.query(
      `UPDATE instagram_reels AS r
       SET position = changes.position,
           display_order = changes.position,
           updated_at = NOW()
       FROM UNNEST($1::UUID[], $2::INTEGER[]) AS changes(id, position)
       WHERE r.id = changes.id`,
      [ids, items.map((item) => item.position)],
    );
    await client.query("COMMIT");
    return getAll();
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getPublicReels() {
  const { rows } = await pool.query(
    `SELECT id, url AS reel_url, title, thumbnail, position
     FROM instagram_reels
     WHERE active = TRUE
     ORDER BY position ASC, created_at ASC`,
  );
  return rows;
}

module.exports = {
  getAll,
  getById,
  positionExists,
  createReel,
  updateReel,
  deleteAndReindex,
  reorderReels,
  getPublicReels,
};
