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

// Issues a new code atomically per email: one advisory lock serialises
// concurrent requests, a cooldown and an hourly cap are enforced from stored
// rows, and every earlier pending code for the same email+purpose is expired so
// exactly one code is ever valid.
async function issue({ email, otpHash, purpose, payload, expiresAt, cooldownMs, hourlyLimit }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`otp:${email}`]);
    const { rows: stats } = await client.query(
      `SELECT
         MAX(created_at) AS last_created,
         COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS hourly
       FROM otp_records WHERE email = $1`,
      [email],
    );
    const { last_created: lastCreated, hourly } = stats[0];
    if (lastCreated && Date.now() - new Date(lastCreated).getTime() < cooldownMs) {
      const wait = Math.ceil((cooldownMs - (Date.now() - new Date(lastCreated).getTime())) / 1000);
      await client.query("ROLLBACK");
      return { limited: `Please wait ${wait} seconds before requesting another code.` };
    }
    if (hourly >= hourlyLimit) {
      await client.query("ROLLBACK");
      return { limited: "Too many verification codes were requested. Please try again later." };
    }
    await client.query(
      `UPDATE otp_records SET expires_at = LEAST(expires_at, NOW())
       WHERE email = $1 AND purpose = $2 AND verified_at IS NULL AND expires_at > NOW()`,
      [email, purpose],
    );
    await client.query(
      `DELETE FROM otp_records WHERE email = $1 AND expires_at < NOW() - INTERVAL '1 day'`,
      [email],
    );
    const { rows } = await client.query(
      `INSERT INTO otp_records (email, otp_hash, purpose, payload, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, email, purpose, expires_at`,
      [email, otpHash, purpose, payload, expiresAt],
    );
    await client.query("COMMIT");
    return { record: rows[0] };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// A code that could not be delivered must not stay valid or count as a request.
async function discard(id) {
  await pool.query("DELETE FROM otp_records WHERE id = $1 AND verified_at IS NULL", [id]);
}

// After a successful verification no other code for the pair may be used.
async function invalidatePending(email, purpose, client = pool) {
  await client.query(
    `UPDATE otp_records SET expires_at = LEAST(expires_at, NOW())
     WHERE email = $1 AND purpose = $2 AND verified_at IS NULL`,
    [email, purpose],
  );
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

module.exports = { create, issue, discard, invalidatePending, findLatestPending, incrementAttempts, markVerified };
