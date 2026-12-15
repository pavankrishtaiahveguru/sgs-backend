const pool = require("../config/database");

async function productExists(productId) {
  const { rows } = await pool.query(
    "SELECT id FROM products WHERE id = $1",
    [productId],
  );
  return Boolean(rows[0]);
}

async function getExistingReview(productId, userId) {
  const { rows } = await pool.query(
    `SELECT id, status
     FROM reviews
     WHERE product_id = $1 AND user_id = $2
     LIMIT 1`,
    [productId, userId],
  );
  return rows[0] || null;
}

async function customerOrderContainsProduct(orderId, userId, productId) {
  const { rows } = await pool.query(
    `SELECT o.id
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = $1
       AND o.user_id = $2
       AND oi.product_id = $3
       AND o.payment_status IN ('PAID', 'PARTIALLY_REFUNDED')
       AND o.shipping_status NOT IN ('CANCELLED', 'RETURNED')
     LIMIT 1`,
    [orderId, userId, productId],
  );
  return Boolean(rows[0]);
}

async function guestOrderContainsProduct(orderId, tokenHash, productId) {
  const { rows } = await pool.query(
    `SELECT o.id
     FROM orders o
     JOIN guest_order_access access ON access.order_id = o.id
     JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = $1
       AND o.is_guest_order = TRUE
       AND access.token_hash = $2
       AND NOT EXISTS (
         SELECT 1
         FROM guest_access_token_revocations revoked
         WHERE revoked.token_hash = access.token_hash
       )
       AND oi.product_id = $3
       AND o.payment_status IN ('PAID', 'PARTIALLY_REFUNDED')
       AND o.shipping_status NOT IN ('CANCELLED', 'RETURNED')
     LIMIT 1`,
    [orderId, tokenHash, productId],
  );
  return Boolean(rows[0]);
}

async function createReview({ productId, userId, rating, title, comment }) {
  const { rows } = await pool.query(
    `INSERT INTO reviews (
       product_id, user_id, rating, title, comment, status
     )
     VALUES ($1,$2,$3,$4,$5,'PENDING')
     ON CONFLICT (product_id, user_id) DO NOTHING
     RETURNING id, product_id, user_id, rating, title, comment,
               status, created_at, updated_at`,
    [productId, userId, rating, title, comment],
  );
  return rows[0];
}

async function createGuestReview({
  guestOrderId,
  productId,
  rating,
  title,
  comment,
}) {
  const { rows } = await pool.query(
    `INSERT INTO reviews (
       product_id, user_id, guest_order_id, rating, title, comment, status
     )
     VALUES ($1,NULL,$2,$3,$4,$5,'PENDING')
     ON CONFLICT (guest_order_id, product_id)
       WHERE guest_order_id IS NOT NULL
     DO NOTHING
     RETURNING id, product_id, user_id, guest_order_id, rating, title,
               comment, status, created_at, updated_at`,
    [productId, guestOrderId, rating, title, comment],
  );
  return rows[0] || null;
}

async function getPublicReviews(productId = null) {
  const values = productId ? [productId] : [];
  const filter = productId ? "AND r.product_id = $1" : "";
  const { rows } = await pool.query(
    `SELECT r.id, r.product_id, r.rating, r.title, r.comment,
            r.created_at,
            COALESCE(u.name, guest_order.guest_name, 'Verified Guest') AS customer_name,
            p.name AS product_name,
            EXISTS (
              SELECT 1
              FROM order_items oi
              JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = r.product_id
                AND (
                  (r.user_id IS NOT NULL AND o.user_id = r.user_id)
                  OR (r.guest_order_id IS NOT NULL AND o.id = r.guest_order_id)
                )
                AND o.payment_status IN ('PAID', 'PARTIALLY_REFUNDED')
                AND o.shipping_status NOT IN ('CANCELLED', 'RETURNED')
            ) AS verified
     FROM reviews r
     LEFT JOIN users u ON u.id = r.user_id
     LEFT JOIN orders guest_order ON guest_order.id = r.guest_order_id
     JOIN products p ON p.id = r.product_id
     WHERE r.status = 'APPROVED'
       ${filter}
     ORDER BY r.created_at DESC
     LIMIT 100`,
    values,
  );
  return rows;
}

async function getPublicSummary(productId = null) {
  const values = productId ? [productId] : [];
  const filter = productId ? "WHERE status = 'APPROVED' AND product_id = $1" : "WHERE status = 'APPROVED'";
  const { rows } = await pool.query(
    `SELECT COUNT(*)::INTEGER AS review_count,
            COALESCE(ROUND(AVG(rating::NUMERIC), 1), 0) AS average_rating,
            COUNT(*) FILTER (WHERE rating = 5)::INTEGER AS rating_5,
            COUNT(*) FILTER (WHERE rating = 4)::INTEGER AS rating_4,
            COUNT(*) FILTER (WHERE rating = 3)::INTEGER AS rating_3,
            COUNT(*) FILTER (WHERE rating = 2)::INTEGER AS rating_2,
            COUNT(*) FILTER (WHERE rating = 1)::INTEGER AS rating_1
     FROM reviews
     ${filter}`,
    values,
  );
  return {
    review_count: rows[0].review_count,
    average_rating: Number(rows[0].average_rating),
    rating_distribution: Object.fromEntries(
      [5, 4, 3, 2, 1].map((rating) => [
        rating,
        rows[0][`rating_${rating}`],
      ]),
    ),
  };
}

async function getMyReviews(userId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.product_id, r.rating, r.title, r.comment,
            r.status, r.created_at, r.updated_at, r.moderated_at,
            p.name AS product_name
     FROM reviews r
     JOIN products p ON p.id = r.product_id
     WHERE r.user_id = $1
     ORDER BY r.created_at DESC`,
    [userId],
  );
  return rows;
}

async function getAdminReviews(status = null) {
  const values = status ? [status] : [];
  const filter = status ? "WHERE r.status = $1" : "";
  const { rows } = await pool.query(
    `SELECT r.id, r.product_id, r.user_id, r.rating, r.title, r.comment,
            r.status, r.admin_note, r.created_at, r.updated_at, r.moderated_at,
            COALESCE(u.name, guest_order.guest_name, 'Guest') AS customer_name,
            u.email AS customer_email,
            p.name AS product_name
     FROM reviews r
     LEFT JOIN users u ON u.id = r.user_id
     LEFT JOIN orders guest_order ON guest_order.id = r.guest_order_id
     JOIN products p ON p.id = r.product_id
     ${filter}
     ORDER BY r.created_at DESC`,
    values,
  );
  return rows;
}

async function getAdminReviewById(id) {
  const { rows } = await pool.query(
    `SELECT r.id, r.product_id, r.user_id, r.rating, r.title, r.comment,
            r.status, r.admin_note, r.created_at, r.updated_at, r.moderated_at,
            COALESCE(u.name, guest_order.guest_name, 'Guest') AS customer_name,
            u.email AS customer_email,
            p.name AS product_name
     FROM reviews r
     LEFT JOIN users u ON u.id = r.user_id
     LEFT JOIN orders guest_order ON guest_order.id = r.guest_order_id
     JOIN products p ON p.id = r.product_id
     WHERE r.id = $1
     LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

async function moderateReview(id, status, adminNote = null) {
  const { rows } = await pool.query(
    `UPDATE reviews
     SET status = $1,
         admin_note = $2,
         moderated_at = NOW(),
         updated_at = NOW()
     WHERE id = $3
     RETURNING id, product_id, user_id, rating, title, comment,
               status, admin_note, created_at, updated_at, moderated_at`,
    [status, adminNote, id],
  );
  return rows[0] || null;
}

async function deleteReview(id) {
  const { rows } = await pool.query(
    "DELETE FROM reviews WHERE id = $1 RETURNING id",
    [id],
  );
  return rows[0] || null;
}

module.exports = {
  productExists,
  getExistingReview,
  customerOrderContainsProduct,
  guestOrderContainsProduct,
  createReview,
  createGuestReview,
  getPublicReviews,
  getPublicSummary,
  getMyReviews,
  getAdminReviews,
  getAdminReviewById,
  moderateReview,
  deleteReview,
};
