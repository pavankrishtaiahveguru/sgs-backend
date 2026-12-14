const { Pool } = require("pg");
const { env } = require("./env");

if (!env.databaseUrl) {
  throw new Error("DATABASE_URL is required to initialize PostgreSQL.");
}

const pool = new Pool({
  connectionString: env.databaseUrl,
  ssl: env.databaseSsl
    ? { rejectUnauthorized: env.databaseSslRejectUnauthorized }
    : undefined,
  max: env.databasePoolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL idle client error.", error.message);
});

module.exports = pool;
