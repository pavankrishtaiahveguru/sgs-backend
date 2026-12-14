const { Pool } = require("pg");
const { env } = require("./env");

let pool;

if (!env.databaseUrl) {
  const missingDatabaseError = () => {
    const error = new Error("DATABASE_URL is not configured.");
    error.code = "DATABASE_CONFIGURATION_ERROR";
    error.statusCode = 503;
    return error;
  };
  pool = {
    async query() {
      throw missingDatabaseError();
    },
    async connect() {
      throw missingDatabaseError();
    },
    async end() {
      return;
    },
  };
} else {
  pool = new Pool({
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
}

module.exports = pool;
