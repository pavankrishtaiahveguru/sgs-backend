// Read-only queries for the Track Order feature. Tracking history itself comes
// from orderTrackingRepository.getTrackingDetails; nothing here duplicates it.
const pool = require("../config/database");

// The contact details an order can be verified against. Never sent to a client.
async function findForLookup(orderNumber) {
  const { rows } = await pool.query(
    `SELECT o.id, o.user_id, u.email AS account_email, u.mobile AS account_mobile,
            u.status AS account_status, o.guest_mobile,
            o.shipping_address->>'guest_email' AS guest_email
     FROM orders o
     LEFT JOIN users u ON u.id = o.user_id
     WHERE o.order_number = $1`,
    [orderNumber],
  );
  return rows[0] || null;
}

async function findOwner(orderId) {
  const { rows } = await pool.query("SELECT user_id FROM orders WHERE id = $1", [orderId]);
  return rows[0] || null;
}

// An explicit column list: addresses, contact details, internal ids and payment
// references are deliberately not selected.
async function findSummary(orderId) {
  const { rows } = await pool.query(
    `SELECT o.id, o.order_number, o.created_at, o.subtotal, o.discount,
            o.shipping_amount, o.total_amount, o.payment_status, o.shipping_status,
            o.shipping_carrier, o.shipping_service_name,
            COALESCE(o.payment_method, (
              SELECT p.method FROM payments p
              WHERE p.order_id = o.id AND p.status = 'CAPTURED' AND p.method IS NOT NULL
              ORDER BY p.updated_at DESC, p.id DESC LIMIT 1
            )) AS payment_method
     FROM orders o WHERE o.id = $1`,
    [orderId],
  );
  if (!rows[0]) return null;
  const [items, returns, expected] = await Promise.all([
    pool.query(
      `SELECT oi.product_name, oi.variant_name, oi.quantity, oi.unit_price, oi.line_total,
              (SELECT pi.image_url FROM product_images pi WHERE pi.product_id = oi.product_id
               ORDER BY pi.is_primary DESC, pi.display_order, pi.created_at LIMIT 1) AS product_image
       FROM order_items oi WHERE oi.order_id = $1 ORDER BY oi.id`,
      [orderId],
    ),
    pool.query(
      "SELECT reference, request_type, status FROM return_requests WHERE order_id = $1 ORDER BY requested_at",
      [orderId],
    ),
    // Only a date a courier actually reported; never calculated.
    pool.query(
      `SELECT expected_delivery_date FROM shipment_tracking_events
       WHERE order_id = $1 AND expected_delivery_date IS NOT NULL
       ORDER BY event_timestamp DESC LIMIT 1`,
      [orderId],
    ),
  ]);
  return {
    ...rows[0],
    items: items.rows,
    return_requests: returns.rows,
    expected_delivery_date: expected.rows[0]?.expected_delivery_date || null,
  };
}

module.exports = { findForLookup, findOwner, findSummary };
