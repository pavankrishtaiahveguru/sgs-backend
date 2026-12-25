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
    // Never more than max. pg does not open these up front: it keeps up to this
    // many open after traffic has created them.
    min: Math.min(env.databasePoolMin, env.databasePoolMax),
    idleTimeoutMillis: env.databaseIdleTimeoutMs,
    // A connection dropped silently by the network stays in the pool and a query
    // on it can hang. TCP keepalive (probing after 10 s without traffic) lets the
    // operating system notice some of these, but how soon, if at all, depends on
    // the OS and network. The maximum lifetime bounds how long such a connection
    // can stay; a query issued before then can still hang.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    maxLifetimeSeconds: env.databaseMaxLifetimeSeconds,
    // Idle connections must not keep one-off scripts and tests running.
    allowExitOnIdle: true,
    connectionTimeoutMillis: 5_000,
  });

  pool.on("error", (error) => {
    console.error("Unexpected PostgreSQL idle client error.", error.message);
  });
}

module.exports = pool;
