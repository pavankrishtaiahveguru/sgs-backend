const pool = require("../config/database");

async function create({ email, otpHash, purpose, payload, expiresAt }) {
  const { rows } = await pool.query(
    `INSERT INTO otp_records (email, otp_hash, purpose, payload, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, email, purpose, expires_at`,
    [email, otpHash, purpose, payload, expiresAt],
  );
  return rows[0];
}

async function findLatestPending(email, purpose, client = pool) {
  const { rows } = await client.query(
    `SELECT id, email, otp_hash, purpose, payload, expires_at, attempt_count
     FROM otp_records
     WHERE email = $1 AND purpose = $2 AND verified_at IS NULL
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE`,
    [email, purpose],
  );
  return rows[0] || null;
}

async function incrementAttempts(id, client = pool) {
  await client.query(
    `UPDATE otp_records SET attempt_count = attempt_count + 1 WHERE id = $1`,
    [id],
  );
}

async function markVerified(id, client = pool) {
  await client.query(
    `UPDATE otp_records SET verified_at = NOW() WHERE id = $1 AND verified_at IS NULL`,
    [id],
  );
}

module.exports = { create, findLatestPending, incrementAttempts, markVerified };
