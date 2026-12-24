const pool = require("../config/database");

const COLUMNS = "is_enabled, heading, message, reopening_message, updated_by, updated_at";

async function getSettings(queryable = pool) {
  const { rows } = await queryable.query(
    `SELECT ${COLUMNS} FROM maintenance_settings WHERE id = 1`,
  );
  return rows[0] || null;
}

function sameSettings(before, next) {
  return (
    before.is_enabled === next.is_enabled &&
    before.heading === next.heading &&
    before.message === next.message &&
    (before.reopening_message || null) === (next.reopening_message || null)
  );
}

// One transaction: lock the row, write it, and append the audit entry (with the
// previous and the new values), so the stored settings and their history can never
// disagree. A save that changes nothing writes nothing and adds no audit entry.
async function saveSettings({ is_enabled, heading, message, reopening_message }, admin) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: beforeRows } = await client.query(
      `SELECT ${COLUMNS} FROM maintenance_settings WHERE id = 1 FOR UPDATE`,
    );
    const before = beforeRows[0] || null;
    const next = { is_enabled, heading, message, reopening_message: reopening_message || null };
    if (before && sameSettings(before, next)) {
      await client.query("COMMIT");
      return { row: before, changed: false };
    }
    const { rows } = await client.query(
      `INSERT INTO maintenance_settings (id, is_enabled, heading, message, reopening_message, updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE
         SET is_enabled = EXCLUDED.is_enabled, heading = EXCLUDED.heading,
             message = EXCLUDED.message, reopening_message = EXCLUDED.reopening_message,
             updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING ${COLUMNS}`,
      [next.is_enabled, next.heading, next.message, next.reopening_message, admin?.id || null],
    );
    await client.query(
      `INSERT INTO maintenance_audit
         (changed_by, changed_by_name, was_enabled, is_enabled, heading, message, reopening_message,
          previous_heading, previous_message, previous_reopening_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        admin?.id || null, admin?.name || null, before?.is_enabled ?? false, next.is_enabled,
        next.heading, next.message, next.reopening_message,
        before?.heading ?? null, before?.message ?? null, before?.reopening_message ?? null,
      ],
    );
    await client.query("COMMIT");
    return { row: rows[0], changed: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function listAudit(limit = 20) {
  const { rows } = await pool.query(
    `SELECT id, changed_at, changed_by_name, was_enabled, is_enabled,
            heading, previous_heading, message, previous_message,
            reopening_message, previous_reopening_message
       FROM maintenance_audit ORDER BY changed_at DESC, id DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

module.exports = { getSettings, saveSettings, listAudit };
