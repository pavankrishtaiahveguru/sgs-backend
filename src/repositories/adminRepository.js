const pool = require("../config/database");

async function findByEmail(email) {
  const { rows } = await pool.query(
    `SELECT id, name, email, password_hash, role, status
     FROM admins WHERE email = $1 LIMIT 1`,
    [email],
  );
  return rows[0] || null;
}

async function findById(id) {
  const { rows } = await pool.query(
    `SELECT id, name, email, role, status, last_login_at, created_at
     FROM admins WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

async function updateLastLogin(id) {
  const { rows } = await pool.query(
    `UPDATE admins
     SET last_login_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND status = 'active'
     RETURNING id, name, email, role, status, last_login_at, created_at`,
    [id],
  );
  return rows[0] || null;
}

module.exports = { findByEmail, findById, updateLastLogin };
