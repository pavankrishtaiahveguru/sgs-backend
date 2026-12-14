const pool = require("../config/database");
const { seedCategoryRecords } = require("./categorySeedData");

async function seedCategories() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const categoryIds = await seedCategoryRecords(client);
    await client.query("COMMIT");
    console.info(`Seeded ${categoryIds.size} initial categories.`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

seedCategories().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
