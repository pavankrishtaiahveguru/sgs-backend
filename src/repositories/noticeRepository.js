const pool = require("../config/database");

const NOTICE_COLUMNS = "id, title, is_enabled, version, created_at, updated_at";

async function loadPoints(queryable, noticeId, { enabledOnly = false } = {}) {
  const { rows } = await queryable.query(
    `SELECT id, content, display_order, is_enabled
     FROM important_notice_points
     WHERE notice_id = $1 ${enabledOnly ? "AND is_enabled = TRUE" : ""}
     ORDER BY display_order ASC`,
    [noticeId],
  );
  return rows;
}

async function getNotice(queryable = pool) {
  const { rows } = await queryable.query(
    `SELECT ${NOTICE_COLUMNS} FROM important_notices WHERE singleton = TRUE`,
  );
  if (!rows[0]) return null;
  return { ...rows[0], points: await loadPoints(queryable, rows[0].id) };
}

async function getActiveNotice() {
  const { rows } = await pool.query(
    `SELECT id, title, version
     FROM important_notices
     WHERE singleton = TRUE AND is_enabled = TRUE`,
  );
  if (!rows[0]) return null;
  const points = await loadPoints(pool, rows[0].id, { enabledOnly: true });
  return { ...rows[0], points };
}

async function saveNotice({ title, points }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO important_notices (singleton, title)
       VALUES (TRUE, $1)
       ON CONFLICT (singleton) DO UPDATE
         SET title = EXCLUDED.title,
             version = important_notices.version + 1,
             updated_at = NOW()
       RETURNING id`,
      [title],
    );
    const noticeId = rows[0].id;
    await client.query(
      "DELETE FROM important_notice_points WHERE notice_id = $1",
      [noticeId],
    );
    for (const [index, point] of points.entries()) {
      await client.query(
        `INSERT INTO important_notice_points
           (notice_id, content, display_order, is_enabled)
         VALUES ($1, $2, $3, $4)`,
        [noticeId, point.content, index + 1, point.is_enabled],
      );
    }
    const notice = await getNotice(client);
    await client.query("COMMIT");
    return notice;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function setEnabled(isEnabled) {
  const { rows } = await pool.query(
    `INSERT INTO important_notices (singleton, is_enabled)
     VALUES (TRUE, $1)
     ON CONFLICT (singleton) DO UPDATE
       SET is_enabled = EXCLUDED.is_enabled, updated_at = NOW()
     RETURNING id`,
    [isEnabled],
  );
  return rows[0].id;
}

module.exports = { getNotice, getActiveNotice, saveNotice, setEnabled };
