const pool = require("../config/database");

async function findByEmail(email, client = pool) {
  const { rows } = await client.query(
    `SELECT id, name, email, mobile, status, created_at
     FROM users WHERE email = $1 LIMIT 1`,
    [email],
  );
  return rows[0] || null;
}

async function findByMobile(mobile, client = pool) {
  const { rows } = await client.query(
    `SELECT id FROM users WHERE mobile = $1 LIMIT 1`,
    [mobile],
  );
  return rows[0] || null;
}

async function create({ name, email, mobile }, client = pool) {
  const { rows } = await client.query(
    `INSERT INTO users (name, email, mobile)
     VALUES ($1, $2, $3)
     RETURNING id, name, email, mobile, status, created_at`,
    [name, email, mobile],
  );
  return rows[0];
}

async function findById(id) {
  const { rows } = await pool.query(
    `SELECT id, name, email, mobile, status, created_at
     FROM users WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

async function updateLastLogin(id, client = pool) {
  const { rows } = await client.query(
    `UPDATE users
     SET last_login_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND status = 'active'
     RETURNING id, name, email, mobile, status, created_at, last_login_at`,
    [id],
  );
  return rows[0] || null;
}

module.exports = { findByEmail, findByMobile, create, findById, updateLastLogin };
