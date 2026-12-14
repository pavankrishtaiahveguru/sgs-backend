const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const pool = require("../config/database");

const migrationsDirectory = path.join(__dirname, "migrations");
const requestedMigration = process.argv[2] || null;

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        checksum VARCHAR(64) NOT NULL,
        executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const availableFiles = (await fs.readdir(migrationsDirectory))
      .filter((filename) => /^\d{3}_[a-z0-9_]+\.sql$/i.test(filename))
      .sort();
    if (requestedMigration && !availableFiles.includes(requestedMigration)) {
      throw new Error(`Migration ${requestedMigration} was not found.`);
    }
    const files = requestedMigration ? [requestedMigration] : availableFiles;
    const { rows: appliedRows } = await client.query(
      "SELECT filename, checksum FROM schema_migrations",
    );
    const applied = new Map(appliedRows.map((row) => [row.filename, row.checksum]));

    for (const filename of files) {
      const sql = await fs.readFile(path.join(migrationsDirectory, filename), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (applied.has(filename)) {
        if (applied.get(filename) !== checksum) {
          throw new Error(`Applied migration ${filename} has changed; create a new migration instead.`);
        }
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)",
          [filename, checksum],
        );
        await client.query("COMMIT");
        console.info(`Applied migration ${filename}.`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${filename} failed: ${error.message}`, { cause: error });
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
