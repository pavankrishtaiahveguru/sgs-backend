const pool = require("../config/database");
const { env } = require("../config/env");

const sampleReviews = [
  {
    name: "Priya Nair",
    email: "seed.review.priya@sgs.local",
    mobile: "+910000001101",
    rating: 5,
    title: "Beautiful collection and lovely finish",
    comment:
      "I found exactly what I needed for a family celebration. The piece looked elegant, felt comfortable, and arrived carefully packed.",
    status: "APPROVED",
    createdAt: "2026-09-12T10:00:00+05:30",
  },
  {
    name: "Anjali Rao",
    email: "seed.review.anjali@sgs.local",
    mobile: "+910000001102",
    rating: 4,
    title: "Great variety for every occasion",
    comment:
      "There are so many lovely styles to choose from. The quality was very good for the price, and I would happily shop here again.",
    status: "APPROVED",
    createdAt: "2026-10-04T11:30:00+05:30",
  },
  {
    name: "Sneha Kulkarni",
    email: "seed.review.sneha@sgs.local",
    mobile: "+910000001103",
    rating: 5,
    title: "A wonderful shopping experience",
    comment:
      "The collection is beautiful and the product matched the description. It made a lovely gift and reached me on time.",
    status: "APPROVED",
    createdAt: "2026-11-18T16:15:00+05:30",
  },
  {
    name: "Riya Sharma",
    email: "seed.review.riya@sgs.local",
    mobile: "+910000001104",
    rating: 4,
    title: "Thoughtful details and helpful service",
    comment:
      "I enjoyed browsing the collection and found a special piece for an upcoming occasion. Looking forward to seeing more designs.",
    status: "PENDING",
    createdAt: "2026-12-02T13:45:00+05:30",
  },
];

async function seedReviews() {
  if (env.nodeEnv !== "development") {
    throw new Error("Sample review data can only be seeded when NODE_ENV=development.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: products } = await client.query(
      `SELECT id
       FROM products
       WHERE active = TRUE
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    );
    if (!products[0]) {
      throw new Error("No active product exists. Seed the catalog before sample reviews.");
    }

    for (const review of sampleReviews) {
      const { rows: users } = await client.query(
        `INSERT INTO users (name, email, mobile)
         VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE
         SET name = EXCLUDED.name,
             mobile = EXCLUDED.mobile,
             updated_at = NOW()
         RETURNING id`,
        [review.name, review.email, review.mobile],
      );

      await client.query(
        `INSERT INTO reviews (
           product_id, user_id, rating, title, comment, status,
           created_at, updated_at, moderated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::VARCHAR, $7, $7,
                 CASE WHEN $6::VARCHAR = 'APPROVED' THEN $7::TIMESTAMPTZ ELSE NULL END)
         ON CONFLICT (product_id, user_id) DO UPDATE
         SET rating = EXCLUDED.rating,
             title = EXCLUDED.title,
             comment = EXCLUDED.comment,
             status = EXCLUDED.status,
             created_at = EXCLUDED.created_at,
             updated_at = EXCLUDED.updated_at,
             moderated_at = EXCLUDED.moderated_at,
             admin_note = NULL`,
        [
          products[0].id,
          users[0].id,
          review.rating,
          review.title,
          review.comment,
          review.status,
          review.createdAt,
        ],
      );
    }

    await client.query("COMMIT");
    console.info("Development sample reviews were applied.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

seedReviews().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
