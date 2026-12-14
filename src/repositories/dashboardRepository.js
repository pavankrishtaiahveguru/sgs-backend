const pool = require("../config/database");

const LOW_STOCK_THRESHOLD = 10;

const PRODUCT_STOCK_CTE = `WITH product_stock AS (
  SELECT
    p.id,
    p.name,
    p.active,
    CASE
      WHEN COUNT(v.id) > 0
        THEN COALESCE(
          SUM(GREATEST(v.stock - vr.reserved_stock, 0))
            FILTER (WHERE v.active = TRUE),
          0
        )::INTEGER
      ELSE GREATEST(
        p.stock - COALESCE((
          SELECT SUM(ir.quantity)
          FROM inventory_reservations ir
          WHERE ir.product_id = p.id
            AND ir.variant_id IS NULL
            AND ir.status = 'RESERVED'
            AND ir.stock_deducted = FALSE
            AND ir.expires_at > NOW()
        ), 0),
        0
      )::INTEGER
    END AS stock
  FROM products p
  LEFT JOIN product_variants v ON v.product_id = p.id
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(ir.quantity), 0)::INTEGER AS reserved_stock
    FROM inventory_reservations ir
    WHERE ir.variant_id = v.id
      AND ir.status = 'RESERVED'
      AND ir.stock_deducted = FALSE
      AND ir.expires_at > NOW()
  ) vr ON TRUE
  GROUP BY p.id
)`;

async function getSummary() {
  const { rows } = await pool.query(
    `${PRODUCT_STOCK_CTE}
     SELECT
       (SELECT COUNT(*)::INTEGER FROM orders) AS total_orders,
       (SELECT COALESCE(SUM(total_amount),0)::NUMERIC(12,2)
        FROM orders
        WHERE payment_status='PAID'
          AND shipping_status <> 'CANCELLED') AS revenue,
       (SELECT COUNT(*)::INTEGER FROM product_stock WHERE active=TRUE) AS products,
       (SELECT COUNT(*)::INTEGER
        FROM product_stock
        WHERE active=TRUE AND stock > 0 AND stock <= $1) AS low_stock,
       (SELECT COUNT(*)::INTEGER FROM reviews WHERE status='PENDING') AS pending_reviews,
       (SELECT COUNT(*)::INTEGER
        FROM coupons
        WHERE active=TRUE
          AND (start_date IS NULL OR start_date<=NOW())
          AND (end_date IS NULL OR end_date>=NOW())
          AND (usage_limit IS NULL OR usage_limit>0)) AS active_coupons`,
    [LOW_STOCK_THRESHOLD],
  );
  return rows[0];
}

async function getRecentOrders(limit = 5) {
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 20);
  const { rows } = await pool.query(
    `SELECT o.id, o.order_number, o.created_at,
            o.total_amount, o.payment_status, o.shipping_status,
            COALESCE(u.name, o.guest_name, o.shipping_address->>'recipient_name', 'Customer') AS customer_name
     FROM orders o
     LEFT JOIN users u ON u.id=o.user_id
     ORDER BY o.created_at DESC
     LIMIT $1`,
    [safeLimit],
  );
  return rows;
}

async function getLowStockProducts(limit = 5) {
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 20);
  const { rows } = await pool.query(
    `${PRODUCT_STOCK_CTE}
     SELECT id, name, stock
     FROM product_stock
     WHERE active=TRUE AND stock > 0 AND stock <= $1
     ORDER BY stock ASC, name ASC
     LIMIT $2`,
    [LOW_STOCK_THRESHOLD, safeLimit],
  );
  return rows;
}

async function getPendingReviews(limit = 5) {
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 20);
  const { rows } = await pool.query(
    `SELECT r.id, r.title, u.name AS customer_name,
            p.name AS product_name
     FROM reviews r
     LEFT JOIN products p ON p.id=r.product_id
     LEFT JOIN users u ON u.id=r.user_id
     WHERE r.status='PENDING'
     ORDER BY r.created_at DESC
     LIMIT $1`,
    [safeLimit],
  );
  return rows;
}

module.exports = {
  getSummary,
  getRecentOrders,
  getLowStockProducts,
  getPendingReviews,
};
