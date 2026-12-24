const { randomUUID } = require("node:crypto");
const pool = require("../config/database");
const AppError = require("../utils/appError");
const { resolveOrderCarrier } = require("../utils/orderCarrier");
const notifications = require("../services/notificationService");

async function insertOrderStatusHistory({
  orderId,
  status,
  source,
  description,
  eventTimestamp = new Date(),
  sourceKey = null,
  actorId = null,
  reason = null,
  metadata = {},
}, client = pool) {
  const { rows } = await client.query(
    `INSERT INTO order_status_history (
       order_id, status, source, description, event_timestamp,
       source_key, actor_id, reason, metadata
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      orderId,
      status,
      source,
      description,
      eventTimestamp,
      sourceKey,
      actorId,
      reason,
      JSON.stringify(metadata),
    ],
  );
  if (rows[0]) {
    await notifications.onOrderStatus(client, { orderId, status, source, sourceKey, metadata });
  }
  return rows[0] || null;
}

async function getAddressById(id, userId, client = pool) {
  const { rows } = await client.query(
    `SELECT id, label, recipient_name, mobile, address_line_1, address_line_2,
            city, state, postal_code, country, is_default
     FROM addresses WHERE id = $1 AND user_id = $2 LIMIT 1`,
    [id, userId],
  );
  return rows[0] || null;
}

async function getGuestOrderById(orderId, tokenHash) {
  const { rows } = await pool.query(
    `SELECT o.id, o.order_number, o.guest_name, o.guest_mobile,
            o.subtotal, o.discount, o.shipping_amount, o.tax_amount,
            o.total_amount, o.payment_status, o.shipping_status,
            o.shipping_carrier, o.shipping_service_name,
            o.tracking_number, o.shipping_address, o.created_at, o.updated_at,
            COALESCE(
              json_agg(
                json_build_object(
                  'product_id', oi.product_id,
                  'variant_id', oi.variant_id,
                  'product_name', oi.product_name,
                  'product_image', (
                    SELECT pi.image_url
                    FROM product_images pi
                    WHERE pi.product_id = oi.product_id
                    ORDER BY pi.is_primary DESC, pi.display_order, pi.created_at
                    LIMIT 1
                  ),
                  'variant_name', oi.variant_name,
                  'sku', oi.sku,
                  'quantity', oi.quantity,
                  'unit_price', oi.unit_price,
                  'line_total', oi.line_total
                ) ORDER BY oi.id
              ) FILTER (WHERE oi.id IS NOT NULL),
              '[]'::JSON
              ) AS items,
              COALESCE((
                SELECT json_agg(
                  json_build_object(
                    'id', p.id,
                    'razorpay_payment_id', p.razorpay_payment_id,
                    'amount', p.amount,
                    'currency', p.currency,
                    'status', p.status,
                    'method', p.method
                  ) ORDER BY p.attempt_number
                )
                FROM payments p
                WHERE p.order_id = o.id
              ), '[]'::JSON) AS payments
     FROM orders o
     JOIN guest_order_access access ON access.order_id = o.id
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = $1
       AND o.is_guest_order = TRUE
       AND access.token_hash = $2
       AND NOT EXISTS (
         SELECT 1
         FROM guest_access_token_revocations revoked
         WHERE revoked.token_hash = access.token_hash
       )
     GROUP BY o.id
     LIMIT 1`,
    [orderId, tokenHash],
  );
  return rows[0] || null;
}

async function getProductForCheckout(
  slug,
  variantName,
  client = pool,
  variantId = null,
  excludeReservationOrderId = null,
) {
  const { rows } = await client.query(
    `SELECT p.id, p.name, p.slug, p.sku, p.price, p.active, p.stock,
            p.category_id, p.subcategory_id,
            p.weight, p.weight_unit, p.rapido_local_delivery_price,
            EXISTS (
              SELECT 1 FROM product_variants active_variant
              WHERE active_variant.product_id = p.id
                AND active_variant.active = TRUE
            ) AS has_variants,
            GREATEST(
              p.stock - COALESCE((
                SELECT SUM(ir.quantity)
                FROM inventory_reservations ir
                WHERE ir.product_id = p.id
                  AND ir.variant_id IS NULL
                  AND ir.status = 'RESERVED'
                  AND ir.stock_deducted = FALSE
                  AND ir.expires_at > NOW()
                  AND ($4::UUID IS NULL OR ir.order_id <> $4)
              ), 0),
              0
            )::INTEGER AS available_stock,
            v.id AS variant_id, v.variant_name, v.size, v.sku AS variant_sku,
            v.price AS variant_price, v.stock AS variant_stock,
            GREATEST(
              v.stock - COALESCE((
                SELECT SUM(ir.quantity)
                FROM inventory_reservations ir
                WHERE ir.variant_id = v.id
                  AND ir.status = 'RESERVED'
                  AND ir.stock_deducted = FALSE
                  AND ir.expires_at > NOW()
                  AND ($4::UUID IS NULL OR ir.order_id <> $4)
              ), 0),
              0
            )::INTEGER AS variant_available_stock,
            v.active AS variant_active,
            p.package_length_cm AS product_length_cm,
            p.package_width_cm AS product_width_cm,
            p.package_height_cm AS product_height_cm,
            v.weight AS variant_weight, v.weight_unit AS variant_weight_unit,
            v.package_length_cm AS variant_length_cm,
            v.package_width_cm AS variant_width_cm,
            v.package_height_cm AS variant_height_cm
     FROM products p
     LEFT JOIN product_variants v
       ON v.product_id = p.id
      AND (
        ($3::UUID IS NOT NULL AND v.id = $3)
        OR (
          $3::UUID IS NULL
          AND $2::TEXT IS NOT NULL
          AND (v.variant_name = $2 OR v.size = $2)
        )
      )
     WHERE p.slug = $1 AND p.active = TRUE
     ORDER BY v.display_order ASC
     LIMIT 1`,
    [slug, variantName || null, variantId, excludeReservationOrderId],
  );
  return rows[0] || null;
}

async function getExpiredPendingGuestOrder(tokenHash, fingerprint, client) {
  const { rows } = await client.query(
    `SELECT o.id FROM orders o
     JOIN guest_order_access access ON access.order_id = o.id
     WHERE access.token_hash = $1
       AND NOT EXISTS (
         SELECT 1
         FROM guest_access_token_revocations revoked
         WHERE revoked.token_hash = access.token_hash
       )
       AND o.is_guest_order = TRUE
       AND o.payment_status = 'PENDING'
       AND o.checkout_fingerprint = $2
       AND o.reservation_expires_at <= NOW()
     LIMIT 1
     FOR UPDATE OF o`,
    [tokenHash, fingerprint],
  );
  return rows[0] || null;
}

async function getCoupon(code, client = pool) {
  if (!code) return null;
  const { rows } = await client.query(
    `SELECT * FROM coupons
     WHERE LOWER(code) = LOWER($1) AND active = TRUE
       AND (start_date IS NULL OR start_date <= NOW())
       AND (end_date IS NULL OR end_date >= NOW())
     LIMIT 1
     FOR UPDATE`,
    [code.trim()],
  );
  return rows[0] || null;
}

async function getCouponUsageCounts(
  couponId,
  userId,
  client = pool,
  guestMobile = null,
) {
  if (!guestMobile) {
    const { rows } = await client.query(
      `SELECT COUNT(*) FILTER (
                WHERE user_id = $2
                  AND (status = 'REDEEMED' OR (status = 'RESERVED' AND expires_at > NOW()))
              )::INTEGER AS customer_count,
              COUNT(*) FILTER (
                WHERE status = 'REDEEMED' OR (status = 'RESERVED' AND expires_at > NOW())
              )::INTEGER AS total_count
       FROM coupon_usage
       WHERE coupon_id = $1`,
      [couponId, userId],
    );
    return rows[0];
  }

  const { rows } = await client.query(
    `SELECT COUNT(*) FILTER (
              WHERE (
                ($2::UUID IS NOT NULL AND cu.user_id = $2)
                OR ($3::TEXT IS NOT NULL AND o.is_guest_order = TRUE
                    AND o.guest_mobile = $3)
              )
                AND (
                  cu.status = 'REDEEMED'
                  OR (cu.status = 'RESERVED' AND cu.expires_at > NOW())
                )
            )::INTEGER AS customer_count,
            COUNT(*) FILTER (
              WHERE cu.status = 'REDEEMED'
                 OR (cu.status = 'RESERVED' AND cu.expires_at > NOW())
            )::INTEGER AS total_count
     FROM coupon_usage cu
     LEFT JOIN orders o ON o.id = cu.order_id
     WHERE cu.coupon_id = $1`,
    [couponId, userId, guestMobile],
  );
  return rows[0];
}

async function getFirstOrderCount(userId, guestMobile, client = pool) {
  if (!guestMobile) {
    const { rows } = await client.query(
      `SELECT COUNT(*)::INTEGER AS count
       FROM orders
       WHERE user_id = $1 AND payment_status = 'PAID'`,
      [userId],
    );
    return rows[0].count;
  }
  const { rows } = await client.query(
    `SELECT COUNT(*)::INTEGER AS count
     FROM orders
     WHERE is_guest_order = TRUE
       AND guest_mobile = $1
       AND payment_status = 'PAID'`,
    [guestMobile],
  );
  return rows[0].count;
}

async function getCouponRestrictions(couponId, productIds, _categoryIds, _subcategoryIds, client = pool) {
  // Eligibility is derived only from trusted database relationships. A cart
  // product qualifies when its id, category or subcategory matches any rule
  // configured for the coupon (rule types combine with OR).
  try {
    const { rows } = await client.query(
      `SELECT
         (SELECT COUNT(*)::INTEGER FROM coupon_products WHERE coupon_id = $1) AS product_rules,
         (SELECT COUNT(*)::INTEGER FROM coupon_categories WHERE coupon_id = $1) AS category_rules,
         (SELECT COUNT(*)::INTEGER FROM coupon_subcategories WHERE coupon_id = $1) AS subcategory_rules,
         COALESCE((
           SELECT ARRAY_AGG(p.id)
           FROM products p
           WHERE p.id = ANY($2::UUID[])
             AND (
               EXISTS (
                 SELECT 1 FROM coupon_products cp
                 WHERE cp.coupon_id = $1 AND cp.product_id = p.id
               )
               OR EXISTS (
                 SELECT 1 FROM coupon_categories cc
                 WHERE cc.coupon_id = $1 AND cc.category_id = p.category_id
               )
               OR EXISTS (
                 SELECT 1 FROM coupon_subcategories cs
                 WHERE cs.coupon_id = $1 AND cs.subcategory_id = p.subcategory_id
               )
             )
         ), ARRAY[]::UUID[]) AS eligible_product_ids`,
      [couponId, productIds],
    );
    return rows[0];
  } catch (error) {
    if (error.code === "42P01") return null;
    throw error;
  }
}

async function createGuestOrderAccess(orderId, tokenHash, client) {
  await client.query(
    `INSERT INTO guest_order_access (order_id, token_hash)
     VALUES ($1, $2)`,
    [orderId, tokenHash],
  );
}

async function revokeGuestOrderAccess(tokenHashes) {
  if (!tokenHashes.length) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT pg_advisory_xact_lock(
         hashtextextended('guest-checkout:' || tokens.token_hash::TEXT, 0)
       )
       FROM UNNEST($1::CHAR(64)[]) AS tokens(token_hash)
       ORDER BY tokens.token_hash`,
      [tokenHashes],
    );
    await client.query(
      `INSERT INTO guest_access_token_revocations (token_hash)
       SELECT token_hash
       FROM UNNEST($1::CHAR(64)[]) AS tokens(token_hash)
       ON CONFLICT (token_hash) DO NOTHING`,
      [tokenHashes],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function isGuestOrderTokenRevoked(tokenHash, client = pool) {
  const { rows } = await client.query(
    `SELECT 1
     FROM guest_access_token_revocations
     WHERE token_hash = $1
     LIMIT 1`,
    [tokenHash],
  );
  return Boolean(rows[0]);
}

async function lockCustomerCheckout(userId, client) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`customer-checkout:${userId}`],
  );
}

async function lockGuestCheckout(tokenHash, client) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`guest-checkout:${tokenHash}`],
  );
}

async function findCheckoutOrder(userId, fingerprint, reuseWindowMinutes, client) {
  const { rows } = await client.query(
    `SELECT id, order_number, created_at, subtotal, discount, shipping_amount,
            tax_amount, total_amount, payment_status, shipping_service,
            shipping_carrier, shipping_service_name, package_weight_grams,
            delivery_method,
            shipping_status, reconciliation_status, reservation_expires_at
     FROM orders
     WHERE user_id = $1
       AND checkout_fingerprint = $2
       AND (
         (
           payment_status = 'PENDING'
           AND created_at >= NOW() - ($3::INTEGER * INTERVAL '1 minute')
         )
         OR (
           payment_status = 'RECONCILIATION_REQUIRED'
           AND reconciliation_status <> 'RESOLVED'
         )
       )
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE`,
    [userId, fingerprint, reuseWindowMinutes],
  );
  return rows[0] || null;
}

async function findGuestOrderByTokenHash(tokenHash, client) {
  const { rows } = await client.query(
    `SELECT o.id, o.order_number, o.created_at, o.subtotal, o.discount,
            o.shipping_amount, o.tax_amount, o.total_amount, o.payment_status,
            o.shipping_service, o.shipping_carrier, o.shipping_service_name,
            o.package_weight_grams, o.delivery_method,
            o.shipping_status, o.reconciliation_status, o.reservation_expires_at,
            o.checkout_fingerprint
     FROM orders o
     JOIN guest_order_access access ON access.order_id = o.id
     WHERE access.token_hash = $1
       AND o.is_guest_order = TRUE
     LIMIT 1
     FOR UPDATE OF o`,
    [tokenHash],
  );
  return rows[0] || null;
}

async function getPendingOrderIdForFingerprint(userId, fingerprint, client = pool) {
  const { rows } = await client.query(
    `SELECT id FROM orders
     WHERE user_id = $1
       AND checkout_fingerprint = $2
       AND payment_status = 'PENDING'
       AND reservation_expires_at > NOW()
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId, fingerprint],
  );
  return rows[0]?.id || null;
}

async function getPendingGuestOrderId(tokenHash, client = pool) {
  const { rows } = await client.query(
    `SELECT o.id
     FROM orders o
     JOIN guest_order_access access ON access.order_id = o.id
     WHERE access.token_hash = $1
       AND NOT EXISTS (
         SELECT 1
         FROM guest_access_token_revocations revoked
         WHERE revoked.token_hash = access.token_hash
       )
       AND o.is_guest_order = TRUE
       AND o.payment_status = 'PENDING'
       AND o.reservation_expires_at > NOW()
     LIMIT 1`,
    [tokenHash],
  );
  return rows[0]?.id || null;
}

async function createOrder({
  userId,
  guestName = null,
  guestMobile = null,
  isGuestOrder = false,
  address,
  subtotal,
  discount,
  shipping,
  tax,
  total,
  couponId,
  checkoutFingerprint,
  reservationExpiresAt,
  shippingService,
  shippingCarrier,
  shippingServiceName,
  packageWeightGrams,
  deliveryMethod,
  shippingStatus = "ORDER_PLACED",
}, client) {
  const { rows } = await client.query(
    `INSERT INTO orders (
       user_id, guest_name, guest_mobile, is_guest_order,
       subtotal, discount, shipping_amount, tax_amount,
       total_amount, coupon_id, payment_status, shipping_status,
       shipping_address, billing_address, checkout_fingerprint,
       reservation_expires_at, shipping_service, shipping_carrier,
       shipping_service_name, package_weight_grams, delivery_method
     )
     VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PENDING',$11,$12,$12,$13,$14,
       $15,$16,$17,$18,$19
     )
     RETURNING id, order_number, created_at, total_amount, payment_status,
               shipping_status, reconciliation_status, reservation_expires_at,
               is_guest_order`,
    [
      userId,
      guestName,
      guestMobile,
      isGuestOrder,
      subtotal,
      discount,
      shipping,
      tax,
      total,
      couponId,
      shippingStatus,
      JSON.stringify(address),
      checkoutFingerprint,
      reservationExpiresAt,
      shippingService,
      shippingCarrier,
      shippingServiceName,
      packageWeightGrams,
      deliveryMethod,
    ],
  );
  return rows[0];
}

async function createOrderItems(orderId, items, client) {
  const insertedItems = [];
  for (const item of items) {
    const { rows } = await client.query(
      `INSERT INTO order_items (
         order_id, product_id, variant_id, product_name, variant_name,
         sku, unit_price, quantity, line_total
       )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      RETURNING id, product_id, variant_id, product_name, variant_name, quantity`,
      [
        orderId,
        item.productId,
        item.variantId,
        item.name,
        item.variantName,
        item.sku,
        item.unitPrice,
        item.quantity,
        item.lineTotal,
      ],
    );
    insertedItems.push(...rows);
  }
  return insertedItems;
}

async function reserveInventory(orderId, items, expiresAt, client) {
  const orderedItems = [...items].sort((a, b) =>
    `${a.variant_id ? "1" : "0"}:${a.product_id}:${a.variant_id || ""}`.localeCompare(
      `${b.variant_id ? "1" : "0"}:${b.product_id}:${b.variant_id || ""}`,
    ),
  );

  for (const item of orderedItems) {
    // NO KEY UPDATE: inserting the order item already holds a key-share lock on
    // this row, and upgrading to FOR UPDATE deadlocks concurrent checkouts.
    const stockResult = item.variant_id
      ? await client.query(
          `SELECT v.stock, v.active AS variant_active, p.active AS product_active
           FROM product_variants v
           JOIN products p ON p.id = v.product_id
           WHERE v.id = $1 AND v.product_id = $2
           FOR NO KEY UPDATE OF v, p`,
          [item.variant_id, item.product_id],
        )
      : await client.query(
          `SELECT stock, active AS product_active
           FROM products
           WHERE id = $1
           FOR NO KEY UPDATE`,
          [item.product_id],
        );
    const stockRow = stockResult.rows[0];
    if (
      !stockRow ||
      !stockRow.product_active ||
      (item.variant_id && !stockRow.variant_active)
    ) {
      throw new AppError(
        "One or more cart items became unavailable during checkout.",
        409,
        [{
          field: "items",
          code: item.variant_id ? "VARIANT_UNAVAILABLE" : "PRODUCT_UNAVAILABLE",
          product_id: item.product_id,
          variant_id: item.variant_id || null,
          product_name: item.product_name || null,
          variant_name: item.variant_name || null,
          requested_quantity: Number(item.quantity),
          available_quantity: 0,
          message: "This product or selected variant is no longer available.",
        }],
      );
    }

    const reservationResult = await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::INTEGER AS reserved_quantity
       FROM inventory_reservations
       WHERE ${item.variant_id ? "variant_id = $1" : "product_id = $1 AND variant_id IS NULL"}
         AND status = 'RESERVED'
         AND stock_deducted = FALSE
         AND expires_at > NOW()`,
      [item.variant_id || item.product_id],
    );
    const before = Number(stockRow.stock);
    const after = before;
    const availableQuantity = Number.isFinite(before)
      ? Math.max(before - Number(reservationResult.rows[0].reserved_quantity), 0)
      : 0;
    if (!Number.isFinite(before) || availableQuantity < item.quantity) {
      throw new AppError(
        "Inventory changed during checkout. Please review your cart.",
        409,
        [{
          field: "items",
          code: availableQuantity === 0 ? "OUT_OF_STOCK" : "INSUFFICIENT_STOCK",
          product_id: item.product_id,
          variant_id: item.variant_id || null,
          product_name: item.product_name || null,
          variant_name: item.variant_name || null,
          requested_quantity: Number(item.quantity),
          available_quantity: availableQuantity,
          message:
            availableQuantity === 0
              ? `${item.product_name || "This item"} is out of stock.`
              : `Only ${availableQuantity} of ${item.product_name || "this item"} are available.`,
        }],
      );
    }

    await client.query(
      `INSERT INTO inventory_transactions (
         product_id, variant_id, transaction_type, quantity,
         stock_before, stock_after, quantity_change,
         previous_quantity, new_quantity, reference_id, note
       )
       VALUES ($1,$2,'ORDER_RESERVATION',$3,$4,$5,0,$4,$5,$6,$7)`,
      [
        item.product_id,
        item.variant_id,
        item.quantity,
        before,
        after,
        orderId,
        "Inventory reserved for pending payment",
      ],
    );
    await client.query(
      `INSERT INTO inventory_reservations (
         order_id, order_item_id, product_id, variant_id,
         quantity, status, stock_deducted, expires_at
       )
       VALUES ($1,$2,$3,$4,$5,'RESERVED',FALSE,$6)`,
      [
        orderId,
        item.id,
        item.product_id,
        item.variant_id,
        item.quantity,
        expiresAt,
      ],
    );
  }
}

async function reserveCouponUsage(couponId, userId, orderId, discountAmount, expiresAt, client) {
  if (!couponId) return;
  await client.query(
    `INSERT INTO coupon_usage (
       coupon_id, user_id, order_id, discount_amount, status, expires_at
     )
     VALUES ($1,$2,$3,$4,'RESERVED',$5)`,
    [couponId, userId, orderId, discountAmount, expiresAt],
  );
}

async function createPaymentAttempt(orderId, attemptNumber, amount, client) {
  const { rows } = await client.query(
    `INSERT INTO payments (
       order_id, attempt_number, amount, currency, status
     )
     VALUES ($1,$2,$3,'INR','PENDING')
     RETURNING id, order_id, attempt_number, amount, currency, status, created_at`,
    [orderId, attemptNumber, amount],
  );
  return rows[0];
}

async function getLatestPaymentAttempt(orderId, client, forUpdate = false) {
  const { rows } = await client.query(
    `SELECT id, order_id, attempt_number, razorpay_order_id,
            amount, currency, status, created_at
     FROM payments
     WHERE order_id = $1
     ORDER BY attempt_number DESC
     LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
    [orderId],
  );
  return rows[0] || null;
}

async function hasActiveReservations(orderId, client) {
  const { rows } = await client.query(
    `SELECT
       (SELECT COUNT(*)::INTEGER FROM order_items WHERE order_id = $1) AS item_count,
       COUNT(*) FILTER (
         WHERE status = 'RESERVED' AND expires_at > NOW()
       )::INTEGER AS active_count,
       COUNT(*)::INTEGER AS reservation_count
     FROM inventory_reservations
     WHERE order_id = $1`,
    [orderId],
  );
  const counts = rows[0];
  return (
    counts.item_count > 0 &&
    counts.reservation_count === counts.item_count &&
    counts.active_count === counts.item_count
  );
}

async function linkRazorpayOrder(paymentId, razorpayOrderId, client) {
  const { rows } = await client.query(
    `UPDATE payments
     SET razorpay_order_id = $2, updated_at = NOW()
     WHERE id = $1 AND status = 'PENDING' AND razorpay_order_id IS NULL
     RETURNING id, order_id, attempt_number, amount, currency, status,
               created_at, razorpay_order_id`,
    [paymentId, razorpayOrderId],
  );
  return rows[0] || null;
}

async function insertWebhookEvent(eventId, eventType, orderId, paymentId, client) {
  const { rows } = await client.query(
    `INSERT INTO razorpay_webhook_events (
       event_id, event_type, order_id, payment_id
     )
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [eventId, eventType, orderId, paymentId],
  );
  return rows.length > 0;
}

async function markPaymentAttemptState(paymentId, status, failureCode, client) {
  await client.query(
    `UPDATE payments
     SET status = $2, failure_code = $3, updated_at = NOW()
     WHERE id = $1 AND status IN ('PENDING', 'AUTHORIZED')`,
    [paymentId, status, failureCode || null],
  );
}

async function lockOrder(orderId, client) {
  const { rows } = await client.query(
    "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
    [orderId],
  );
  return rows[0] || null;
}

async function getPaymentByRazorpayOrder(
  razorpayOrderId,
  client = pool,
  forUpdate = false,
) {
  const { rows } = await client.query(
    `SELECT p.*, o.user_id, o.order_number, o.total_amount,
            o.payment_status, o.shipping_status, o.reconciliation_status,
            o.is_guest_order, access.token_hash AS guest_access_token_hash,
            EXISTS (
              SELECT 1
              FROM guest_access_token_revocations revoked
              WHERE revoked.token_hash = access.token_hash
            ) AS guest_access_revoked_at
     FROM payments p
     JOIN orders o ON o.id = p.order_id
     LEFT JOIN guest_order_access access ON access.order_id = o.id
     WHERE p.razorpay_order_id = $1
     LIMIT 1
     ${forUpdate ? "FOR UPDATE OF p" : ""}`,
    [razorpayOrderId],
  );
  return rows[0] || null;
}

async function getPaymentById(orderId, paymentId, client) {
  const { rows } = await client.query(
    `SELECT * FROM payments
     WHERE order_id = $1 AND id = $2
     LIMIT 1 FOR UPDATE`,
    [orderId, paymentId],
  );
  return rows[0] || null;
}

async function getReservations(orderId, client) {
  const { rows } = await client.query(
    `SELECT id, order_item_id, product_id, variant_id, quantity,
            status, stock_deducted, expires_at,
            expires_at > NOW() AS is_active
     FROM inventory_reservations
     WHERE order_id = $1
     ORDER BY product_id, variant_id, id
     FOR UPDATE`,
    [orderId],
  );
  return rows;
}

async function releaseReservations(orderId, client, note) {
  const reservations = await getReservations(orderId, client);
  for (const reservation of reservations) {
    if (reservation.status !== "RESERVED") continue;
    const stockResult = reservation.variant_id
      ? await client.query(
          `SELECT stock FROM product_variants WHERE id = $1 FOR NO KEY UPDATE`,
          [reservation.variant_id],
        )
      : await client.query(
          `SELECT stock FROM products WHERE id = $1 FOR NO KEY UPDATE`,
          [reservation.product_id],
        );
    if (!stockResult.rows[0]) {
      throw new AppError("Unable to release reserved inventory.", 409);
    }
    let before = stockResult.rows[0].stock;
    let after = before;
    const result = reservation.stock_deducted
      ? reservation.variant_id
        ? await client.query(
            `UPDATE product_variants
             SET stock = stock + $1, updated_at = NOW()
             WHERE id = $2
             RETURNING stock - $1 AS stock_before, stock AS stock_after`,
            [reservation.quantity, reservation.variant_id],
          )
        : await client.query(
            `UPDATE products
             SET stock = stock + $1, updated_at = NOW()
             WHERE id = $2
             RETURNING stock - $1 AS stock_before, stock AS stock_after`,
            [reservation.quantity, reservation.product_id],
          )
      : { rows: [{ stock_before: before, stock_after: before }] };
    if (!result.rows[0]) {
      throw new AppError("Unable to release reserved inventory.", 409);
    }
    before = result.rows[0].stock_before;
    after = result.rows[0].stock_after;
    const released = await client.query(
      `UPDATE inventory_reservations
       SET status = 'RELEASED', updated_at = NOW()
       WHERE id = $1 AND status = 'RESERVED'
       RETURNING id`,
      [reservation.id],
    );
    if (!released.rows[0]) continue;
    await client.query(
      `INSERT INTO inventory_transactions (
         product_id, variant_id, transaction_type, quantity,
         stock_before, stock_after, quantity_change,
         previous_quantity, new_quantity, reference_id, note
       )
       VALUES ($1,$2,'ORDER_CANCELLATION',$3,$4,$5,$6,$4,$5,$7,$8)`,
      [
        reservation.product_id,
        reservation.variant_id,
        reservation.quantity,
        before,
        after,
        reservation.stock_deducted ? reservation.quantity : 0,
        orderId,
        note,
      ],
    );
  }
  await client.query(
    `UPDATE coupon_usage
     SET status = 'RELEASED', expires_at = NULL
     WHERE order_id = $1 AND status = 'RESERVED'`,
    [orderId],
  );
  return reservations.filter((reservation) => reservation.status === "RESERVED").length;
}

async function commitReservedInventory(orderId, reservations, client) {
  const groupedReservations = new Map();
  for (const reservation of reservations) {
    if (reservation.status !== "RESERVED" || reservation.stock_deducted) continue;
    const key = reservation.variant_id || reservation.product_id;
    const group = groupedReservations.get(key) || {
      product_id: reservation.product_id,
      variant_id: reservation.variant_id,
      quantity: 0,
    };
    group.quantity += reservation.quantity;
    groupedReservations.set(key, group);
  }

  const groups = [...groupedReservations.entries()]
    .map(([key, group]) => ({ key, ...group }))
    .sort((a, b) => a.key.localeCompare(b.key));
  for (const group of groups) {
    const stockResult = group.variant_id
      ? await client.query(
          `SELECT stock FROM product_variants WHERE id = $1 FOR NO KEY UPDATE`,
          [group.variant_id],
        )
      : await client.query(
          `SELECT stock FROM products WHERE id = $1 FOR NO KEY UPDATE`,
          [group.product_id],
        );
    if (!stockResult.rows[0]) return false;
    const reservedResult = await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::INTEGER AS reserved_quantity
       FROM inventory_reservations
       WHERE ${group.variant_id ? "variant_id = $1" : "product_id = $1 AND variant_id IS NULL"}
         AND status = 'RESERVED'
         AND stock_deducted = FALSE
         AND expires_at > NOW()`,
      [group.variant_id || group.product_id],
    );
    if (stockResult.rows[0].stock < reservedResult.rows[0].reserved_quantity) {
      return false;
    }
  }

  for (const reservation of reservations) {
    if (reservation.status !== "RESERVED") continue;
    if (reservation.stock_deducted) {
      const committed = await client.query(
        `UPDATE inventory_reservations
         SET status = 'COMMITTED', updated_at = NOW()
         WHERE id = $1 AND status = 'RESERVED'
         RETURNING id`,
        [reservation.id],
      );
      if (!committed.rows[0]) {
        throw new AppError("Inventory reservation changed during payment.", 409);
      }
      continue;
    }

    const result = reservation.variant_id
      ? await client.query(
          `UPDATE product_variants
           SET stock = stock - $1, updated_at = NOW()
           WHERE id = $2 AND stock >= $1
           RETURNING stock + $1 AS stock_before, stock AS stock_after`,
          [reservation.quantity, reservation.variant_id],
        )
      : await client.query(
          `UPDATE products
           SET stock = stock - $1, updated_at = NOW()
           WHERE id = $2 AND stock >= $1
           RETURNING stock + $1 AS stock_before, stock AS stock_after`,
          [reservation.quantity, reservation.product_id],
        );
    if (!result.rows[0]) {
      throw new AppError("Unable to deduct reserved inventory.", 409);
    }
    const { stock_before: before, stock_after: after } = result.rows[0];
    await client.query(
      `INSERT INTO inventory_transactions (
         product_id, variant_id, transaction_type, quantity,
         stock_before, stock_after, quantity_change,
         previous_quantity, new_quantity, reference_id, note
       )
       VALUES ($1,$2,'ORDER_DEDUCTION',$3,$4,$5,$6,$4,$5,$7,$8)`,
      [
        reservation.product_id,
        reservation.variant_id,
        reservation.quantity,
        before,
        after,
        -reservation.quantity,
        orderId,
        "Inventory deducted after confirmed payment",
      ],
    );
    const committed = await client.query(
      `UPDATE inventory_reservations
       SET status = 'COMMITTED', stock_deducted = TRUE, updated_at = NOW()
       WHERE id = $1 AND status = 'RESERVED'
       RETURNING id`,
      [reservation.id],
    );
    if (!committed.rows[0]) {
      throw new AppError("Inventory reservation changed during payment.", 409);
    }
  }
  return true;
}

async function expirePendingOrder(orderId, client, note = "Payment reservation expired") {
  const order = await lockOrder(orderId, client);
  if (!order || order.payment_status !== "PENDING") return false;
  await releaseReservations(orderId, client, note);
  await client.query(
    `UPDATE payments
     SET status = 'EXPIRED', updated_at = NOW()
     WHERE order_id = $1 AND status IN ('PENDING', 'AUTHORIZED', 'FAILED')`,
    [orderId],
  );
  await client.query(
    `UPDATE orders
     SET payment_status = 'EXPIRED',
         shipping_status = 'CANCELLED',
         updated_at = NOW()
     WHERE id = $1 AND payment_status = 'PENDING'`,
    [orderId],
  );
  await insertOrderStatusHistory({
    orderId,
    status: "CANCELLED",
    source: "SYSTEM",
    description: "Order cancelled after the payment reservation expired.",
    sourceKey: `payment-expired:${orderId}`,
  }, client);
  return true;
}

async function getExpiredPendingOrders(client, limit = 100) {
  const { rows } = await client.query(
    `SELECT id FROM orders
     WHERE payment_status = 'PENDING'
       AND reservation_expires_at <= NOW()
     ORDER BY reservation_expires_at, id
     LIMIT $1
     FOR UPDATE SKIP LOCKED`,
    [limit],
  );
  return rows;
}

async function getExpiredPendingOrderForFingerprint(userId, fingerprint, client) {
  const { rows } = await client.query(
    `SELECT id FROM orders
     WHERE user_id = $1 AND payment_status = 'PENDING'
       AND checkout_fingerprint = $2
       AND reservation_expires_at <= NOW()
     ORDER BY reservation_expires_at, id
     LIMIT 1
     FOR UPDATE`,
    [userId, fingerprint],
  );
  return rows[0] || null;
}

async function finalizeCapturedPayment({
  orderId,
  paymentId,
  razorpayPaymentId,
  razorpaySignature,
  method,
  amountPaise,
  currency,
  amountMatches,
}, client) {
  const order = await lockOrder(orderId, client);
  if (!order) throw new AppError("Order was not found.", 404);
  const paymentResult = await client.query(
    "SELECT * FROM payments WHERE id = $1 FOR UPDATE",
    [paymentId],
  );
  const payment = paymentResult.rows[0];
  if (!payment) throw new AppError("Payment attempt was not found.", 404);
  if (payment.order_id !== orderId) {
    throw new AppError("Payment attempt does not belong to this order.", 409);
  }

  if (
    payment.status === "CAPTURED" &&
    payment.razorpay_payment_id === razorpayPaymentId
  ) {
    return order;
  }

  await client.query(
    `UPDATE payments
     SET razorpay_payment_id = COALESCE($2, razorpay_payment_id),
         razorpay_signature = COALESCE($3, razorpay_signature),
         method = COALESCE($4, method),
         status = 'CAPTURED',
         gateway_amount_paise = $5,
         gateway_currency = $6,
         updated_at = NOW()
     WHERE id = $1`,
    [paymentId, razorpayPaymentId, razorpaySignature, method, amountPaise, currency],
  );

  if (order.payment_status === "PAID") {
    await client.query(
      `UPDATE payments SET refund_status = 'REQUIRED', updated_at = NOW()
       WHERE id = $1`,
      [paymentId],
    );
    await client.query(
      `UPDATE orders
       SET reconciliation_status = 'DUPLICATE_PAYMENT_REFUND_REQUIRED',
           updated_at = NOW()
       WHERE id = $1`,
      [order.id],
    );
    return { ...order, reconciliation_status: "DUPLICATE_PAYMENT_REFUND_REQUIRED" };
  }

  if (!amountMatches) {
    await releaseReservations(order.id, client, "Captured payment requires refund review");
    await client.query(
      `UPDATE payments SET refund_status = 'REQUIRED', updated_at = NOW()
       WHERE id = $1`,
      [paymentId],
    );
    await client.query(
      `UPDATE orders
       SET payment_status = 'RECONCILIATION_REQUIRED',
           reconciliation_status = 'PAYMENT_MISMATCH_REFUND_REQUIRED',
           updated_at = NOW()
       WHERE id = $1`,
      [order.id],
    );
    return {
      ...order,
      payment_status: "RECONCILIATION_REQUIRED",
      reconciliation_status: "PAYMENT_MISMATCH_REFUND_REQUIRED",
    };
  }

  const reservations = await getReservations(order.id, client);
  const { rows: itemCountRows } = await client.query(
    "SELECT COUNT(*)::INTEGER AS count FROM order_items WHERE order_id = $1",
    [order.id],
  );
  const reservationValid =
    reservations.length === itemCountRows[0].count &&
    reservations.length > 0 &&
    reservations.every(
      (reservation) => reservation.status === "RESERVED" && reservation.is_active,
    );

  if (!reservationValid || order.payment_status !== "PENDING") {
    await releaseReservations(order.id, client, "Captured payment requires refund review");
    await client.query(
      `UPDATE payments SET refund_status = 'REQUIRED', updated_at = NOW()
       WHERE id = $1`,
      [paymentId],
    );
    const reservationExpired =
      order.reservation_expires_at &&
      new Date(order.reservation_expires_at).getTime() <= Date.now();
    const reconciliationStatus =
      order.payment_status === "EXPIRED" || reservationExpired
        ? "LATE_CAPTURE_REFUND_REQUIRED"
        : "INVENTORY_REFUND_REQUIRED";
    await client.query(
      `UPDATE orders
       SET payment_status = 'RECONCILIATION_REQUIRED',
           reconciliation_status = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [order.id, reconciliationStatus],
    );
    return {
      ...order,
      payment_status: "RECONCILIATION_REQUIRED",
      reconciliation_status: reconciliationStatus,
    };
  }

  const inventoryCommitted = await commitReservedInventory(order.id, reservations, client);
  if (!inventoryCommitted) {
    await releaseReservations(order.id, client, "Captured payment requires refund review");
    await client.query(
      `UPDATE payments SET refund_status = 'REQUIRED', updated_at = NOW()
       WHERE id = $1`,
      [paymentId],
    );
    await client.query(
      `UPDATE orders
       SET payment_status = 'RECONCILIATION_REQUIRED',
           reconciliation_status = 'INVENTORY_REFUND_REQUIRED',
           updated_at = NOW()
       WHERE id = $1`,
      [order.id],
    );
    return {
      ...order,
      payment_status: "RECONCILIATION_REQUIRED",
      reconciliation_status: "INVENTORY_REFUND_REQUIRED",
    };
  }
  await client.query(
    `UPDATE coupon_usage
     SET status = 'REDEEMED', expires_at = NULL
     WHERE order_id = $1 AND status = 'RESERVED'`,
    [order.id],
  );
  await client.query(
    `UPDATE orders
     SET payment_status = 'PAID',
         shipping_status = 'CONFIRMED',
         reconciliation_status = 'NONE',
         updated_at = NOW()
     WHERE id = $1`,
    [order.id],
  );
  await insertOrderStatusHistory({
    orderId: order.id,
    status: "CONFIRMED",
    source: "SYSTEM",
    description: "Payment verified and order confirmed.",
    sourceKey: `payment-confirmed:${paymentId}`,
  }, client);
  return { ...order, payment_status: "PAID", shipping_status: "CONFIRMED" };
}

async function markPaymentFailed(paymentId, method, failureCode, client) {
  await client.query(
    `UPDATE payments
     SET status = 'FAILED',
         method = COALESCE($2, method),
         failure_code = $3,
         updated_at = NOW()
     WHERE id = $1 AND status IN ('PENDING', 'AUTHORIZED')`,
    [paymentId, method, failureCode || null],
  );
  await notifications.onPaymentFailed(client, { paymentId });
}

async function recordManualRefund(orderId, paymentId, refundId, client) {
  const payment = await getPaymentById(orderId, paymentId, client);
  if (!payment) return null;
  if (payment.status !== "CAPTURED" || payment.refund_status !== "REQUIRED") {
    throw new AppError("This payment is not awaiting a refund.", 409);
  }
  await client.query(
    `UPDATE payments
     SET refund_status = 'REFUNDED', refund_id = $3, updated_at = NOW()
     WHERE order_id = $1 AND id = $2`,
    [orderId, paymentId, refundId],
  );
  const { rows } = await client.query(
    `SELECT COUNT(*) FILTER (
              WHERE status = 'CAPTURED' AND refund_status = 'NONE'
            )::INTEGER AS valid_captures,
            COUNT(*) FILTER (
              WHERE status = 'CAPTURED' AND refund_status = 'REFUNDED'
            )::INTEGER AS refunded_captures
     FROM payments WHERE order_id = $1`,
    [orderId],
  );
  let nextStatus = "PENDING";
  if (rows[0].valid_captures > 0) {
    nextStatus = "PAID";
  } else if (rows[0].refunded_captures > 0) {
    nextStatus = "REFUNDED";
  }
  await client.query(
    `UPDATE orders
     SET payment_status = CASE
           WHEN $2 = 'REFUNDED' THEN 'REFUNDED'
           WHEN $2 = 'PAID' THEN 'PAID'
           ELSE payment_status
         END,
         reconciliation_status = CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM payments
             WHERE order_id = $1 AND refund_status = 'REQUIRED'
           ) THEN 'RESOLVED'
           ELSE reconciliation_status
         END,
         shipping_status = CASE
           WHEN $2 = 'REFUNDED'
             AND shipping_status IN ('PENDING', 'ORDER_PLACED', 'CONFIRMED', 'PROCESSING')
             AND NOT EXISTS (
               SELECT 1 FROM order_shipments WHERE order_id = $1
             )
           THEN 'CANCELLED'
           ELSE shipping_status
         END,
         updated_at = NOW()
     WHERE id = $1`,
    [orderId, nextStatus],
  );
  if (nextStatus === "REFUNDED") {
    await client.query(
      `UPDATE coupon_usage
       SET status = 'RELEASED', expires_at = NULL
       WHERE order_id = $1 AND status = 'REDEEMED'`,
      [orderId],
    );
  }
  const { rows: orderRows } = await client.query(
    `SELECT payment_status, reconciliation_status, shipping_status
     FROM orders WHERE id = $1`,
    [orderId],
  );
  if (orderRows[0]?.shipping_status === "CANCELLED") {
    await insertOrderStatusHistory({
      orderId,
      status: "CANCELLED",
      source: "SYSTEM",
      description: "Order cancelled after its payment was fully refunded.",
      sourceKey: `payment-refunded:${paymentId}`,
    }, client);
  }
  return {
    refund_id: refundId,
    status: "REFUNDED",
    order_payment_status: orderRows[0]?.payment_status,
    reconciliation_status: orderRows[0]?.reconciliation_status,
  };
}

async function getOrdersByUser(userId) {
  const { rows } = await pool.query(
    `SELECT o.*, COALESCE(
       json_agg(
         json_build_object(
           'product_id', oi.product_id,
           'variant_id', oi.variant_id,
           'product_name', oi.product_name,
           'variant_name', oi.variant_name,
           'sku', oi.sku,
           'quantity', oi.quantity,
           'unit_price', oi.unit_price,
           'line_total', oi.line_total
         ) ORDER BY oi.id
       ) FILTER (WHERE oi.id IS NOT NULL),
       '[]'::JSON
     ) AS items,
       COALESCE(
         (SELECT json_agg(json_build_object(
            'id', p.id,
            'attempt_number', p.attempt_number,
            'razorpay_order_id', p.razorpay_order_id,
            'razorpay_payment_id', p.razorpay_payment_id,
            'amount', p.amount,
            'currency', p.currency,
            'gateway_amount_paise', p.gateway_amount_paise,
            'gateway_currency', p.gateway_currency,
            'failure_code', p.failure_code,
            'status', p.status,
            'refund_status', p.refund_status,
            'refund_id', p.refund_id,
            'method', p.method
          ) ORDER BY p.attempt_number)
          FROM payments p WHERE p.order_id = o.id),
         '[]'::JSON
       ) AS payments
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = $1
     GROUP BY o.id
     ORDER BY o.created_at DESC`,
    [userId],
  );
  return rows;
}

async function getOrderById(orderId, userId) {
  const { rows } = await pool.query(
    `SELECT o.*,
       COALESCE(
         json_agg(
           json_build_object(
             'product_id', oi.product_id,
             'variant_id', oi.variant_id,
             'product_name', oi.product_name,
             'product_image', (
               SELECT pi.image_url
               FROM product_images pi
               WHERE pi.product_id = oi.product_id
               ORDER BY pi.is_primary DESC, pi.display_order, pi.created_at
               LIMIT 1
             ),
             'variant_name', oi.variant_name,
             'sku', oi.sku,
             'quantity', oi.quantity,
             'unit_price', oi.unit_price,
             'line_total', oi.line_total
           ) ORDER BY oi.id
         ) FILTER (WHERE oi.id IS NOT NULL),
         '[]'::JSON
       ) AS items,
       COALESCE((
         SELECT json_agg(
           json_build_object(
             'id', p.id,
             'attempt_number', p.attempt_number,
             'razorpay_order_id', p.razorpay_order_id,
             'razorpay_payment_id', p.razorpay_payment_id,
             'amount', p.amount,
             'currency', p.currency,
             'gateway_amount_paise', p.gateway_amount_paise,
             'gateway_currency', p.gateway_currency,
             'failure_code', p.failure_code,
             'status', p.status,
             'refund_status', p.refund_status,
             'refund_id', p.refund_id,
             'method', p.method
           ) ORDER BY p.attempt_number
         ) FROM payments p WHERE p.order_id = o.id
       ),
         '[]'::JSON
       ) AS payments
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = $1 AND o.user_id = $2
     GROUP BY o.id
     LIMIT 1`,
    [orderId, userId],
  );
  return rows[0] || null;
}

async function createAddress(userId, input) {
  const { rows } = await pool.query(
    `INSERT INTO addresses (
       user_id, label, recipient_name, mobile, address_line_1,
       address_line_2, city, state, postal_code, country, is_default
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING *`,
    [
      userId,
      input.label || null,
      input.recipient_name,
      input.mobile,
      input.address_line_1,
      input.address_line_2 || null,
      input.city,
      input.state,
      input.postal_code,
      input.country || "India",
      input.is_default || false,
    ],
  );
  return rows[0];
}

async function updateAddress(id, userId, input) {
  const { rows } = await pool.query(
    `UPDATE addresses SET
       label = COALESCE($3,label),
       recipient_name = COALESCE($4,recipient_name),
       mobile = COALESCE($5,mobile),
       address_line_1 = COALESCE($6,address_line_1),
       address_line_2 = COALESCE($7,address_line_2),
       city = COALESCE($8,city),
       state = COALESCE($9,state),
       postal_code = COALESCE($10,postal_code),
       country = COALESCE($11,country),
       is_default = COALESCE($12,is_default),
       updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [
      id,
      userId,
      input.label,
      input.recipient_name,
      input.mobile,
      input.address_line_1,
      input.address_line_2,
      input.city,
      input.state,
      input.postal_code,
      input.country,
      input.is_default,
    ],
  );
  return rows[0] || null;
}

async function deleteAddress(id, userId) {
  const { rows } = await pool.query(
    `DELETE FROM addresses WHERE id=$1 AND user_id=$2 RETURNING id`,
    [id, userId],
  );
  return rows[0] || null;
}

async function getAdminOrderById(orderId) {
  const { rows } = await pool.query(
    `SELECT o.*,
       COALESCE(u.name, o.guest_name, o.shipping_address->>'recipient_name') AS customer_name,
       u.email AS customer_email,
       COALESCE(u.mobile, o.guest_mobile) AS customer_mobile,
       COALESCE(
         json_agg(
           json_build_object(
             'product_id', oi.product_id,
             'product_name', oi.product_name,
             'product_image', (
               SELECT pi.image_url
               FROM product_images pi
               WHERE pi.product_id = oi.product_id
               ORDER BY pi.is_primary DESC, pi.display_order, pi.created_at
               LIMIT 1
             ),
             'variant_name', oi.variant_name,
             'sku', oi.sku,
             'quantity', oi.quantity,
             'unit_price', oi.unit_price,
             'line_total', oi.line_total
           ) ORDER BY oi.id
         ) FILTER (WHERE oi.id IS NOT NULL),
         '[]'::JSON
       ) AS items,
       COALESCE(
         (
           SELECT json_agg(
             json_build_object(
               'id', p.id,
               'attempt_number', p.attempt_number,
               'razorpay_order_id', p.razorpay_order_id,
               'razorpay_payment_id', p.razorpay_payment_id,
               'amount', p.amount,
               'currency', p.currency,
               'gateway_amount_paise', p.gateway_amount_paise,
               'gateway_currency', p.gateway_currency,
               'failure_code', p.failure_code,
               'status', p.status,
               'refund_status', p.refund_status,
               'refund_id', p.refund_id,
               'method', p.method
             ) ORDER BY p.attempt_number
           )
           FROM payments p
           WHERE p.order_id = o.id
         ),
         '[]'::JSON
       ) AS payments
     FROM orders o
     LEFT JOIN users u ON u.id = o.user_id
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = $1
     GROUP BY o.id, u.name, u.email, u.mobile
     LIMIT 1`,
    [orderId],
  );
  return rows[0] || null;
}

async function getAllOrders(limit = null) {
  const safeLimit = limit ? Math.min(Math.max(Number(limit) || 100, 1), 500) : null;
  const { rows } = await pool.query(
    `SELECT o.*, COALESCE(u.name, o.guest_name, o.shipping_address->>'recipient_name') AS customer_name,
       u.email AS customer_email, COALESCE(u.mobile, o.guest_mobile) AS customer_mobile,
       COALESCE(json_agg(
         json_build_object(
           'product_id', oi.product_id,
           'product_name', oi.product_name,
           'product_image', (
             SELECT pi.image_url
             FROM product_images pi
             WHERE pi.product_id = oi.product_id
             ORDER BY pi.is_primary DESC, pi.display_order, pi.created_at
             LIMIT 1
           ),
           'variant_name', oi.variant_name,
           'sku', oi.sku,
           'quantity', oi.quantity,
           'unit_price', oi.unit_price,
           'line_total', oi.line_total
         ) ORDER BY oi.id
       ) FILTER (WHERE oi.id IS NOT NULL), '[]'::JSON) AS items
       , COALESCE(
         (SELECT json_agg(json_build_object(
            'id', p.id,
            'attempt_number', p.attempt_number,
            'razorpay_order_id', p.razorpay_order_id,
            'razorpay_payment_id', p.razorpay_payment_id,
            'amount', p.amount,
            'currency', p.currency,
            'gateway_amount_paise', p.gateway_amount_paise,
            'gateway_currency', p.gateway_currency,
            'failure_code', p.failure_code,
            'status', p.status,
            'refund_status', p.refund_status,
            'refund_id', p.refund_id,
            'method', p.method
          ) ORDER BY p.attempt_number)
          FROM payments p WHERE p.order_id = o.id),
         '[]'::JSON
       ) AS payments
     FROM orders o
     LEFT JOIN users u ON u.id=o.user_id
     LEFT JOIN order_items oi ON oi.order_id=o.id
     GROUP BY o.id,u.name,u.email,u.mobile
     ORDER BY o.created_at DESC
     ${safeLimit ? "LIMIT $1" : ""}`,
    safeLimit ? [safeLimit] : [],
  );
  return rows;
}

async function markOrderProcessing(orderId, adminId, reason) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const order = await lockOrder(orderId, client);
    if (!order) {
      await client.query("ROLLBACK");
      return null;
    }
    if (order.shipping_status === "PROCESSING") {
      throw new AppError("This order is already marked as processing.", 409);
    }
    if (order.payment_status !== "PAID" || order.shipping_status !== "CONFIRMED") {
      throw new AppError("Only a paid, confirmed order can be marked as processing.", 409);
    }
    const { rows: shipmentRows } = await client.query(
      "SELECT id FROM order_shipments WHERE order_id = $1 FOR UPDATE",
      [orderId],
    );
    if (shipmentRows[0]) {
      throw new AppError("Order processing status is locked after shipment creation.", 409);
    }
    const { rows } = await client.query(
      `UPDATE orders SET shipping_status='PROCESSING', updated_at=NOW()
       WHERE id=$1
       RETURNING *`,
      [orderId],
    );
    await insertOrderStatusHistory({
      orderId,
      status: "PROCESSING",
      source: "ADMIN",
      description: "Order preparation started.",
      actorId: adminId,
      reason,
      sourceKey: `admin-processing:${orderId}`,
    }, client);
    await client.query("COMMIT");
    return rows[0] || null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const RAPIDO_STATUS_SEQUENCE = [
  "CONFIRMED",
  "PROCESSING",
  "SHIPPED",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
];
const RAPIDO_STATUS_DESCRIPTIONS = {
  SHIPPED: "Order handed over for local delivery.",
  OUT_FOR_DELIVERY: "Order is out for local delivery.",
  DELIVERED: "Order delivered by local delivery.",
};

// Manual delivery progress for Rapido Local orders. No carrier API is called and
// no AWB or carrier tracking event is created; the change is recorded in the
// order status history as an ADMIN action so customers see the real status.
async function markRapidoLocalStatus(orderId, adminId, status, reason) {
  if (!Object.hasOwn(RAPIDO_STATUS_DESCRIPTIONS, status)) {
    throw new AppError("Unsupported manual delivery status.", 400);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const order = await lockOrder(orderId, client);
    if (!order) {
      await client.query("ROLLBACK");
      return null;
    }
    if (
      resolveOrderCarrier(order) !== "RAPIDO" ||
      order.delivery_method !== "LOCAL_MANUAL"
    ) {
      throw new AppError(
        "Manual delivery status updates are only available for Rapido Local orders.",
        409,
      );
    }
    if (order.payment_status !== "PAID") {
      throw new AppError("Only a paid order can be progressed for delivery.", 409);
    }
    if (order.shipping_status === status) {
      await client.query("COMMIT");
      return order;
    }
    const currentIndex = RAPIDO_STATUS_SEQUENCE.indexOf(order.shipping_status);
    const targetIndex = RAPIDO_STATUS_SEQUENCE.indexOf(status);
    if (currentIndex < 0 || currentIndex < RAPIDO_STATUS_SEQUENCE.indexOf("PROCESSING")) {
      throw new AppError(
        "Mark the order as processing before updating local delivery progress.",
        409,
      );
    }
    if (targetIndex <= currentIndex) {
      throw new AppError("Delivery status can only move forward.", 409);
    }
    if (targetIndex !== currentIndex + 1) {
      throw new AppError(
        `Delivery status must follow the sequence Processing, Shipped, Out for Delivery, Delivered. The next step is ${RAPIDO_STATUS_SEQUENCE[currentIndex + 1].replaceAll("_", " ").toLowerCase()}.`,
        409,
      );
    }
    const { rows } = await client.query(
      `UPDATE orders SET shipping_status = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [orderId, status],
    );
    await insertOrderStatusHistory({
      orderId,
      status,
      source: "ADMIN",
      description: RAPIDO_STATUS_DESCRIPTIONS[status],
      actorId: adminId,
      reason,
      sourceKey: `admin-rapido:${orderId}:${status}`,
      metadata: { delivery_method: "LOCAL_MANUAL" },
    }, client);
    await client.query("COMMIT");
    return rows[0] || null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// A failed local delivery attempt is an exception, not a milestone: the order
// stays Out for Delivery and an ADMIN history entry is recorded for it.
async function recordRapidoDeliveryFailed(orderId, adminId, reason, attemptKey = null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const order = await lockOrder(orderId, client);
    if (!order) {
      await client.query("ROLLBACK");
      return null;
    }
    if (
      resolveOrderCarrier(order) !== "RAPIDO" ||
      order.delivery_method !== "LOCAL_MANUAL"
    ) {
      throw new AppError(
        "Manual delivery updates are only available for Rapido Local orders.",
        409,
      );
    }
    if (order.payment_status !== "PAID" || order.shipping_status !== "OUT_FOR_DELIVERY") {
      throw new AppError(
        "A failed delivery can only be recorded for a paid order that is out for delivery.",
        409,
      );
    }
    // Every genuine attempt gets its own audit row and email. A retry is
    // recognised by the caller's attempt key (stable across retries of one
    // submission) or, without a key, by an identical reason recorded in the last
    // minute. The key becomes part of the history source key and so of the
    // notification idempotency key.
    let sourceKey;
    if (attemptKey) {
      sourceKey = `admin-rapido-delivery-failed:${orderId}:${attemptKey}`;
    } else {
      const { rows: recent } = await client.query(
        `SELECT 1 FROM order_status_history
         WHERE order_id = $1 AND metadata->>'event_type' = 'DELIVERY_FAILED'
           AND reason = $2 AND created_at > NOW() - INTERVAL '60 seconds'
         LIMIT 1`,
        [orderId, reason],
      );
      if (recent.length) {
        await client.query("COMMIT");
        return order;
      }
      sourceKey = `admin-rapido-delivery-failed:${orderId}:${randomUUID()}`;
    }
    const { rows: counted } = await client.query(
      `SELECT COUNT(*)::INTEGER AS attempts FROM order_status_history
       WHERE order_id = $1 AND metadata->>'event_type' = 'DELIVERY_FAILED'`,
      [orderId],
    );
    await insertOrderStatusHistory({
      orderId,
      status: "OUT_FOR_DELIVERY",
      source: "ADMIN",
      description: "Delivery attempt failed.",
      actorId: adminId,
      reason,
      sourceKey,
      metadata: {
        delivery_method: "LOCAL_MANUAL",
        event_type: "DELIVERY_FAILED",
        attempt_number: counted[0].attempts + 1,
      },
    }, client);
    await client.query("COMMIT");
    return order;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  recordRapidoDeliveryFailed,
  markRapidoLocalStatus,
  insertOrderStatusHistory,
  getAddressById,
  getProductForCheckout,
  getCoupon,
  getCouponUsageCounts,
  getFirstOrderCount,
  getCouponRestrictions,
  lockCustomerCheckout,
  lockGuestCheckout,
  findCheckoutOrder,
  findGuestOrderByTokenHash,
  getPendingOrderIdForFingerprint,
  getPendingGuestOrderId,
  createOrder,
  createGuestOrderAccess,
  revokeGuestOrderAccess,
  isGuestOrderTokenRevoked,
  createOrderItems,
  reserveInventory,
  getReservations,
  commitReservedInventory,
  reserveCouponUsage,
  createPaymentAttempt,
  getLatestPaymentAttempt,
  hasActiveReservations,
  linkRazorpayOrder,
  markPaymentAttemptState,
  lockOrder,
  getPaymentByRazorpayOrder,
  getPaymentById,
  insertWebhookEvent,
  releaseReservations,
  expirePendingOrder,
  getExpiredPendingOrders,
  getExpiredPendingOrderForFingerprint,
  getExpiredPendingGuestOrder,
  finalizeCapturedPayment,
  markPaymentFailed,
  recordManualRefund,
  getOrdersByUser,
  getOrderById,
  getAdminOrderById,
  getGuestOrderById,
  createAddress,
  updateAddress,
  deleteAddress,
  getAllOrders,
  markOrderProcessing,
};
