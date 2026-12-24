const pool = require("../config/database");
const notifications = require("../services/notificationService");

const ACTIVE_EXCLUDED = ["REJECTED"];

async function getPublishedPolicy(client = pool) {
  const { rows } = await client.query(
    `SELECT * FROM return_policies WHERE is_published
     ORDER BY version DESC LIMIT 1`,
  );
  return rows[0] || null;
}

async function getLatestPolicy(client = pool) {
  const { rows } = await client.query(
    "SELECT * FROM return_policies ORDER BY version DESC LIMIT 1",
  );
  return rows[0] || null;
}

// Every policy write runs in ONE transaction behind an advisory lock, so version
// numbers are assigned without gaps or collisions and a publish can never overlap
// another publish. Publishing unpublishes the previous current version inside the
// same transaction; the partial unique index (migration 053) is the backstop that
// makes a second published row impossible even if this code were bypassed.
const POLICY_LOCK_KEY = "return_policy_versions";

async function createPolicyVersion(data, adminId, existingClient = null) {
  const client = existingClient || (await pool.connect());
  const ownsTransaction = !existingClient;
  try {
    if (ownsTransaction) await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [POLICY_LOCK_KEY]);
    if (data.is_published) {
      // Only the flag of the old current version changes; its content stays as it was.
      await client.query("UPDATE return_policies SET is_published = FALSE WHERE is_published");
    }
    const { rows } = await client.query(
      `INSERT INTO return_policies (
         version, is_published, policy_text, return_window_days,
         exchange_window_days, refund_includes_shipping, reverse_shipping_payer,
         exchange_price_difference_mode, excluded_notes, created_by, published_at
       )
       VALUES (
         COALESCE((SELECT MAX(version) FROM return_policies), 0) + 1,
         $1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $1 THEN NOW() END
       )
       RETURNING *`,
      [
        data.is_published,
        data.policy_text,
        data.return_window_days,
        data.exchange_window_days,
        data.refund_includes_shipping,
        data.reverse_shipping_payer,
        data.exchange_price_difference_mode,
        data.excluded_notes,
        adminId,
      ],
    );
    if (ownsTransaction) await client.query("COMMIT");
    return rows[0];
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

const POLICY_STATUS_SQL = `CASE WHEN p.is_published THEN 'PUBLISHED'
                                WHEN p.published_at IS NOT NULL THEN 'SUPERSEDED'
                                ELSE 'DRAFT' END`;

// Read-only version history (newest first). Content is not included in the list.
async function listPolicyVersions() {
  const { rows } = await pool.query(
    `SELECT p.id, p.version, p.is_published, ${POLICY_STATUS_SQL} AS status,
            p.created_at, p.published_at, a.name AS created_by_name,
            (SELECT COUNT(*)::int FROM return_requests r WHERE r.policy_id = p.id) AS request_count
       FROM return_policies p LEFT JOIN admins a ON a.id = p.created_by
      ORDER BY p.version DESC`,
  );
  return rows;
}

async function getPolicyVersion(version) {
  const { rows } = await pool.query(
    `SELECT p.*, ${POLICY_STATUS_SQL} AS status, a.name AS created_by_name,
            (SELECT COUNT(*)::int FROM return_requests r WHERE r.policy_id = p.id) AS request_count
       FROM return_policies p LEFT JOIN admins a ON a.id = p.created_by
      WHERE p.version = $1`,
    [version],
  );
  return rows[0] || null;
}

// Lookup is by normalized order number; ownership is verified by the caller.
async function findOrderForLookup(orderNumber) {
  const { rows } = await pool.query(
    `SELECT o.id, o.order_number, o.user_id, o.is_guest_order, o.guest_mobile,
            u.email AS user_email, u.mobile AS user_mobile
     FROM orders o
     LEFT JOIN users u ON u.id = o.user_id
     WHERE o.order_number = $1`,
    [orderNumber],
  );
  return rows[0] || null;
}

async function getOrderSummary(orderId, client = pool) {
  const { rows } = await client.query(
    `SELECT o.id, o.order_number, o.created_at, o.payment_status, o.shipping_status,
            o.user_id, o.is_guest_order, o.discount, o.subtotal, NOW() AS db_now,
            (SELECT MAX(h.event_timestamp) FROM order_status_history h
              WHERE h.order_id = o.id AND h.status = 'DELIVERED') AS delivered_at
     FROM orders o WHERE o.id = $1`,
    [orderId],
  );
  return rows[0] || null;
}

async function getItemsWithEligibility(orderId, client = pool) {
  const { rows } = await client.query(
    `SELECT oi.id AS order_item_id, oi.product_id, oi.variant_id,
            oi.product_name, oi.variant_name, oi.quantity, oi.unit_price,
            (SELECT pi.image_url FROM product_images pi
              WHERE pi.product_id = oi.product_id
              ORDER BY pi.is_primary DESC, pi.display_order ASC LIMIT 1) AS image_url,
            (SELECT v.active AND p.active AND v.stock >= oi.quantity
               FROM product_variants v JOIN products p ON p.id = v.product_id
              WHERE v.id = oi.variant_id) AS replacement_in_stock,
            oi.quantity - COALESCE((
              SELECT SUM(ri.quantity) FROM return_request_items ri
              JOIN return_requests r ON r.id = ri.request_id
              WHERE ri.order_item_id = oi.id AND r.status <> ALL($2::text[])
            ), 0) AS eligible_quantity
     FROM order_items oi
     WHERE oi.order_id = $1
     ORDER BY oi.product_name, oi.id`,
    [orderId, ACTIVE_EXCLUDED],
  );
  return rows.map((row) => ({
    ...row,
    quantity: Number(row.quantity),
    eligible_quantity: Number(row.eligible_quantity),
    unit_price: Number(row.unit_price),
  }));
}

async function lockOrderRow(orderId, client) {
  const { rows } = await client.query(
    "SELECT id FROM orders WHERE id = $1 FOR UPDATE",
    [orderId],
  );
  return rows[0] || null;
}

async function getVariantForExchange(variantId, client = pool) {
  const { rows } = await client.query(
    `SELECT v.id, v.product_id, v.price, v.stock, v.active AS variant_active,
            p.active AS product_active, v.variant_name
     FROM product_variants v JOIN products p ON p.id = v.product_id
     WHERE v.id = $1`,
    [variantId],
  );
  return rows[0] || null;
}

async function getReplacementOptions(productId, client = pool) {
  const { rows } = await client.query(
    `SELECT v.id, v.variant_name, v.size, v.price, v.stock
     FROM product_variants v JOIN products p ON p.id = v.product_id
     WHERE v.product_id = $1 AND v.active AND p.active AND v.stock > 0
     ORDER BY v.display_order, v.variant_name`,
    [productId],
  );
  return rows;
}

async function insertRequest(data, client) {
  const prefix = data.type === "EXCHANGE" ? "SGS-EXC-" : "SGS-RET-";
  // requested_at and the admin deadline come from the database clock, never from
  // the browser or the application server.
  const { rows } = await client.query(
    `INSERT INTO return_requests (
       reference, request_type, order_id, user_id, reason_code, comments,
       policy_id, policy_snapshot, request_category, issue_type,
       delivered_at_snapshot, customer_submission_deadline,
       requested_at, admin_approval_deadline, transport_payer
     )
     VALUES ($1 || nextval('return_request_sequence')::text,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
             NOW(), CASE WHEN $13::int IS NULL THEN NULL ELSE NOW() + ($13::int * INTERVAL '1 hour') END, $14)
     RETURNING *`,
    [
      prefix,
      data.type,
      data.orderId,
      data.userId,
      data.reasonCode,
      data.comments,
      data.policyId,
      JSON.stringify(data.policySnapshot),
      data.category,
      data.issueType || null,
      data.deliveredAt || null,
      data.customerSubmissionDeadline || null,
      data.adminApprovalHours ?? null,
      data.category === "WRONG_DAMAGED" ? "STORE" : null,
    ],
  );
  return rows[0];
}

async function insertRequestItem(requestId, item, client) {
  const { rows } = await client.query(
    `INSERT INTO return_request_items (
       request_id, order_item_id, quantity, unit_price,
       replacement_product_id, replacement_variant_id, replacement_unit_price
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [
      requestId,
      item.orderItemId,
      item.quantity,
      item.unitPrice,
      item.replacementProductId || null,
      item.replacementVariantId || null,
      item.replacementUnitPrice ?? null,
    ],
  );
  return rows[0];
}

async function insertEvent(event, client = pool) {
  await client.query(
    `INSERT INTO return_request_events (
       request_id, event_type, from_status, to_status, actor_type, actor_id,
       note, customer_visible, metadata, created_at
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, clock_timestamp())`,
    [
      event.requestId,
      event.eventType,
      event.fromStatus || null,
      event.toStatus || null,
      event.actorType,
      event.actorId || null,
      event.note || null,
      event.customerVisible !== false,
      JSON.stringify(event.metadata || {}),
    ],
  );
  await notifications.onReturnEvent(client, event);
}

async function lockRequest(requestId, client) {
  const { rows } = await client.query(
    "SELECT * FROM return_requests WHERE id = $1 FOR UPDATE",
    [requestId],
  );
  return rows[0] || null;
}

async function setStatus(requestId, status, fields, client) {
  const { rows } = await client.query(
    `UPDATE return_requests
     SET status = $2::varchar,
         rejection_reason = COALESCE($3, rejection_reason),
         customer_message = COALESCE($4, customer_message),
         closed_at = CASE WHEN $2::varchar = 'CLOSED' THEN NOW() ELSE closed_at END,
         -- First decision only: never overwritten by later workflow steps.
         admin_decision_at = CASE WHEN $5::boolean AND admin_decision_at IS NULL THEN NOW() ELSE admin_decision_at END,
         admin_decision_reason = CASE WHEN $5::boolean AND admin_decision_at IS NULL THEN $6 ELSE admin_decision_reason END,
         admin_decision_by = CASE WHEN $5::boolean AND admin_decision_at IS NULL THEN $7::uuid ELSE admin_decision_by END,
         updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [
      requestId,
      status,
      fields.rejectionReason || null,
      fields.customerMessage || null,
      Boolean(fields.decision),
      fields.decisionReason || null,
      fields.decisionBy || null,
    ],
  );
  return rows[0];
}

const REQUEST_SELECT = `
  SELECT r.id, r.reference, r.request_type, r.status, r.order_id, r.reason_code,
         r.comments, r.rejection_reason, r.customer_message, r.requested_at,
         r.updated_at, r.closed_at, r.replacement_order_id, r.policy_snapshot,
         r.request_category, r.issue_type, r.delivered_at_snapshot,
         r.customer_submission_deadline, r.admin_approval_deadline,
         r.admin_decision_at, r.admin_decision_reason, r.admin_decision_by,
         r.transport_payer, r.transport_charge_paise, r.refund_calculation,
         r.transport_charge_recorded_by, r.transport_charge_recorded_at, r.transport_charge_reason,
         NOW() AS db_now,
         o.order_number, o.payment_status, o.shipping_carrier,
         COALESCE(u.name, o.guest_name) AS customer_name,
         COALESCE(u.mobile, o.guest_mobile) AS customer_phone,
         u.email AS customer_email,
         ro.order_number AS replacement_order_number,
         ro.shipping_status AS replacement_shipping_status,
         (SELECT COALESCE(json_agg(json_build_object(
              'id', ri.id, 'order_item_id', ri.order_item_id,
              'quantity', ri.quantity, 'unit_price', ri.unit_price,
              'product_name', oi.product_name, 'variant_name', oi.variant_name,
              'product_id', oi.product_id, 'variant_id', oi.variant_id,
              'ordered_quantity', oi.quantity,
              'image_url', (SELECT pi.image_url FROM product_images pi
                             WHERE pi.product_id = oi.product_id
                             ORDER BY pi.is_primary DESC, pi.display_order ASC LIMIT 1)
            ) ORDER BY oi.product_name), '[]'::json)
          FROM return_request_items ri
          JOIN order_items oi ON oi.id = ri.order_item_id
          WHERE ri.request_id = r.id) AS items,
         (SELECT json_build_object('carrier', s.carrier, 'tracking_number', s.tracking_number,
                 'status', s.status, 'instructions', s.instructions, 'updated_at', s.updated_at)
          FROM return_shipments s WHERE s.request_id = r.id AND s.status <> 'CANCELLED'
          LIMIT 1) AS return_shipment,
         (SELECT COALESCE(SUM(f.amount_paise), 0)::BIGINT FROM return_refunds f
           WHERE f.request_id = r.id AND f.status = 'PROCESSED') AS refunded_paise,
         (SELECT f.status FROM return_refunds f WHERE f.request_id = r.id
           ORDER BY f.created_at DESC LIMIT 1) AS latest_refund_status
  FROM return_requests r
  JOIN orders o ON o.id = r.order_id
  LEFT JOIN users u ON u.id = o.user_id
  LEFT JOIN orders ro ON ro.id = r.replacement_order_id`;

async function listForUser(userId) {
  const { rows } = await pool.query(
    `${REQUEST_SELECT} WHERE r.user_id = $1 ORDER BY r.requested_at DESC LIMIT 100`,
    [userId],
  );
  return rows;
}

async function getById(requestId, client = pool) {
  const { rows } = await client.query(`${REQUEST_SELECT} WHERE r.id = $1`, [requestId]);
  return rows[0] || null;
}

async function getEvents(requestId, customerOnly) {
  const { rows } = await pool.query(
    `SELECT event_type, from_status, to_status, actor_type, note, created_at,
            ${customerOnly ? "" : "actor_id, metadata, customer_visible,"} id
     FROM return_request_events
     WHERE request_id = $1 ${customerOnly ? "AND customer_visible" : ""}
     ORDER BY created_at ASC, id ASC`,
    [requestId],
  );
  return rows;
}

async function getRefunds(requestId, client = pool) {
  const { rows } = await client.query(
    `SELECT id, razorpay_refund_id, amount_paise, currency, status,
            failure_reason, gateway_status, created_at, updated_at
     FROM return_refunds WHERE request_id = $1 ORDER BY created_at ASC`,
    [requestId],
  );
  return rows;
}

async function listAdmin({ type, category, status, overdue, courier, from, to, search, page, limit }) {
  const params = [];
  const where = [];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (type) add("r.request_type = ?", type);
  if (category) add("r.request_category = ?", category);
  if (overdue) where.push("(r.status = 'REQUESTED' AND r.admin_approval_deadline < NOW())");
  if (status) add("r.status = ?", status);
  if (courier) {
    add(
      `EXISTS (SELECT 1 FROM return_shipments s WHERE s.request_id = r.id
               AND s.status <> 'CANCELLED' AND s.carrier = ?)`,
      courier,
    );
  }
  if (from) add("r.requested_at >= ?::date", from);
  if (to) add("r.requested_at < (?::date + 1)", to);
  if (search) {
    params.push(`%${search}%`);
    const n = `$${params.length}`;
    where.push(
      `(r.reference ILIKE ${n} OR o.order_number ILIKE ${n} OR
        COALESCE(u.name, o.guest_name) ILIKE ${n} OR
        COALESCE(u.mobile, o.guest_mobile) ILIKE ${n})`,
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const offset = (page - 1) * limit;
  const { rows } = await pool.query(
    `${REQUEST_SELECT} ${whereSql}
     ORDER BY r.requested_at DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`,
    params,
  );
  const countResult = await pool.query(
    `SELECT COUNT(*)::INTEGER AS total FROM return_requests r
     JOIN orders o ON o.id = r.order_id LEFT JOIN users u ON u.id = o.user_id ${whereSql}`,
    params,
  );
  return { rows, total: countResult.rows[0].total };
}

async function counts(type, category) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::INTEGER AS total,
       COUNT(*) FILTER (WHERE status = 'REQUESTED')::INTEGER AS pending,
       COUNT(*) FILTER (WHERE status = 'REQUESTED' AND admin_approval_deadline < NOW())::INTEGER AS overdue,
       COUNT(*) FILTER (WHERE status NOT IN ('REQUESTED','REJECTED'))::INTEGER AS approved,
       COUNT(*) FILTER (WHERE status IN ('REJECTED'))::INTEGER AS rejected,
       COUNT(*) FILTER (WHERE status = 'RETURN_PICKUP_PENDING')::INTEGER AS pickup_pending,
       COUNT(*) FILTER (WHERE status = 'RETURN_RECEIVED')::INTEGER AS received,
       COUNT(*) FILTER (WHERE status = 'INSPECTION_PENDING')::INTEGER AS inspection_pending,
       COUNT(*) FILTER (WHERE status IN ('REFUND_PENDING','REFUND_PROCESSING'))::INTEGER AS refund_processing,
       COUNT(*) FILTER (WHERE status = 'REFUNDED')::INTEGER AS refund_completed,
       COUNT(*) FILTER (WHERE status = 'EXCHANGE_REPLACEMENT_PENDING')::INTEGER AS exchange_replacement_pending,
       COUNT(*) FILTER (WHERE status = 'EXCHANGE_COMPLETED')::INTEGER AS exchange_completed
     FROM return_requests
     WHERE ($1::text IS NULL OR request_type = $1)
       AND ($2::text IS NULL OR request_category = $2)`,
    [type || null, category || null],
  );
  return rows[0];
}

async function getActiveShipment(requestId, client) {
  const { rows } = await client.query(
    "SELECT * FROM return_shipments WHERE request_id = $1 AND status <> 'CANCELLED' FOR UPDATE",
    [requestId],
  );
  return rows[0] || null;
}

async function insertShipment(requestId, data, adminId, client) {
  const { rows } = await client.query(
    `INSERT INTO return_shipments (request_id, carrier, tracking_number, instructions, created_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [requestId, data.carrier, data.tracking_number || null, data.instructions || null, adminId],
  );
  return rows[0];
}

async function updateShipmentStatus(shipmentId, status, client) {
  await client.query(
    "UPDATE return_shipments SET status = $2, updated_at = NOW() WHERE id = $1",
    [shipmentId, status],
  );
}

async function upsertInspection(requestId, outcome, notes, adminId, client) {
  await client.query(
    `INSERT INTO return_inspections (request_id, outcome, notes, inspected_by)
     VALUES ($1,$2,$3,$4)`,
    [requestId, outcome, notes, adminId],
  );
}

async function getItemsForRefund(requestId, client) {
  const { rows } = await client.query(
    "SELECT quantity, unit_price FROM return_request_items WHERE request_id = $1",
    [requestId],
  );
  return rows;
}

// Every line of the order, needed to split the order-level discount.
async function getOrderLines(orderId, client) {
  const { rows } = await client.query(
    "SELECT id AS order_item_id, unit_price, quantity FROM order_items WHERE order_id = $1 ORDER BY id",
    [orderId],
  );
  return rows.map((row) => ({
    order_item_id: row.order_item_id,
    unit_price_paise: Math.round(Number(row.unit_price) * 100),
    ordered_quantity: Number(row.quantity),
  }));
}

// Quantity of each line already claimed by EARLIER, non-rejected requests, so a
// partial return only takes its own share of that line's discount.
async function getRequestItemsWithPrior(request, client) {
  const { rows } = await client.query(
    `SELECT ri.order_item_id, ri.quantity,
            COALESCE((
              SELECT SUM(o.quantity) FROM return_request_items o
              JOIN return_requests r2 ON r2.id = o.request_id
              WHERE o.order_item_id = ri.order_item_id AND r2.id <> $1 AND r2.status <> 'REJECTED'
                AND (r2.requested_at, r2.id) < ($2::timestamptz, $1::uuid)
            ), 0) AS prior_quantity
     FROM return_request_items ri WHERE ri.request_id = $1 ORDER BY ri.order_item_id`,
    [request.id, request.requested_at],
  );
  return rows.map((row) => ({
    order_item_id: row.order_item_id,
    quantity: Number(row.quantity),
    prior_quantity: Number(row.prior_quantity),
  }));
}

async function saveRefundCalculation(requestId, calculation, payer, client) {
  await client.query(
    `UPDATE return_requests
     SET refund_calculation = $2::jsonb, transport_payer = COALESCE($3, transport_payer), updated_at = NOW()
     WHERE id = $1`,
    [requestId, JSON.stringify(calculation), payer || null],
  );
}

// Set-once: the WHERE clause makes a second record (or a concurrent one that
// slipped past the application check) update nothing, so a charge can never be
// replaced or deducted twice. Returns false when a charge already exists.
async function setTransportCharge(requestId, { paise, adminId, reason }, client) {
  const { rowCount } = await client.query(
    `UPDATE return_requests
     SET transport_charge_paise = $2, transport_charge_recorded_by = $3,
         transport_charge_recorded_at = NOW(), transport_charge_reason = $4, updated_at = NOW()
     WHERE id = $1 AND transport_charge_paise IS NULL`,
    [requestId, paise, adminId, reason || null],
  );
  return rowCount === 1;
}

async function insertChargeHistory(entry, client) {
  const { rows } = await client.query(
    `INSERT INTO return_transport_charge_history
       (request_id, sequence, kind, previous_amount_paise, amount_paise, reason, admin_id)
     VALUES ($1,
       (SELECT COALESCE(MAX(sequence), 0) + 1 FROM return_transport_charge_history WHERE request_id = $1),
       $2,$3,$4,$5,$6) RETURNING *`,
    [entry.requestId, entry.kind, entry.previousPaise ?? null, entry.paise, entry.reason || null, entry.adminId],
  );
  return rows[0];
}

// Replaces the current charge only if it still equals what the admin saw
// (optimistic check on top of the row lock), so a stale or duplicate form fails.
async function replaceTransportCharge(requestId, { expectedPaise, paise, adminId, reason }, client) {
  const { rowCount } = await client.query(
    `UPDATE return_requests
     SET transport_charge_paise = $3, transport_charge_recorded_by = $4,
         transport_charge_recorded_at = NOW(), transport_charge_reason = $5, updated_at = NOW()
     WHERE id = $1 AND transport_charge_paise = $2`,
    [requestId, expectedPaise, paise, adminId, reason],
  );
  return rowCount === 1;
}

async function getChargeHistory(requestId) {
  const { rows } = await pool.query(
    `SELECT sequence, kind, previous_amount_paise, amount_paise, reason, admin_id, created_at
     FROM return_transport_charge_history WHERE request_id = $1 ORDER BY sequence ASC`,
    [requestId],
  );
  return rows.map((row) => ({
    ...row,
    previous_amount_paise: row.previous_amount_paise === null ? null : Number(row.previous_amount_paise),
    amount_paise: Number(row.amount_paise),
  }));
}

async function hasAnyRefund(requestId, client) {
  const { rows } = await client.query("SELECT 1 FROM return_refunds WHERE request_id = $1 LIMIT 1", [requestId]);
  return rows.length > 0;
}

async function getNotifications(requestId) {
  const { rows } = await pool.query(
    `SELECT template_key, status, skip_reason, recipient_type, created_at, sent_at
     FROM email_notifications WHERE request_id = $1 ORDER BY created_at ASC`,
    [requestId],
  );
  return rows;
}

async function getCapturedPayment(orderId, client) {
  const { rows } = await client.query(
    `SELECT id, razorpay_payment_id, gateway_amount_paise, gateway_currency, status, method
     FROM payments
     WHERE order_id = $1 AND status = 'CAPTURED' AND razorpay_payment_id IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`,
    [orderId],
  );
  return rows[0] || null;
}

async function committedRefundPaise(paymentId, client) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(amount_paise), 0)::BIGINT AS total
     FROM return_refunds WHERE payment_id = $1 AND status <> 'FAILED'`,
    [paymentId],
  );
  return Number(rows[0].total);
}

async function insertRefund(data, client) {
  const { rows } = await client.query(
    `INSERT INTO return_refunds (
       request_id, payment_id, razorpay_payment_id, amount_paise, currency,
       idempotency_key, created_by, calculation_snapshot
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING *`,
    [
      data.requestId,
      data.paymentId,
      data.razorpayPaymentId,
      data.amountPaise,
      data.currency,
      data.idempotencyKey,
      data.adminId,
      data.calculation ? JSON.stringify(data.calculation) : null,
    ],
  );
  return rows[0];
}

async function countRefundAttempts(requestId, client) {
  const { rows } = await client.query(
    "SELECT COUNT(*)::INTEGER AS n FROM return_refunds WHERE request_id = $1",
    [requestId],
  );
  return rows[0].n;
}

async function updateRefund(refundId, fields, client = pool) {
  const { rows } = await client.query(
    `UPDATE return_refunds
     SET status = COALESCE($2, status),
         razorpay_refund_id = COALESCE($3, razorpay_refund_id),
         gateway_status = COALESCE($4, gateway_status),
         failure_reason = COALESCE($5, failure_reason),
         updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [
      refundId,
      fields.status || null,
      fields.razorpayRefundId || null,
      fields.gatewayStatus || null,
      fields.failureReason || null,
    ],
  );
  return rows[0];
}

async function lockRefund(refundId, client) {
  const { rows } = await client.query(
    "SELECT * FROM return_refunds WHERE id = $1 FOR UPDATE",
    [refundId],
  );
  return rows[0] || null;
}

async function findRefundByGatewayId(razorpayRefundId, client) {
  const { rows } = await client.query(
    "SELECT * FROM return_refunds WHERE razorpay_refund_id = $1 FOR UPDATE",
    [razorpayRefundId],
  );
  return rows[0] || null;
}

async function findRefundByIdempotencyKey(key, client) {
  const { rows } = await client.query(
    "SELECT * FROM return_refunds WHERE idempotency_key = $1 FOR UPDATE",
    [key],
  );
  return rows[0] || null;
}

async function refundsOfRequest(requestId, client) {
  const { rows } = await client.query(
    "SELECT * FROM return_refunds WHERE request_id = $1 ORDER BY created_at",
    [requestId],
  );
  return rows;
}

async function syncOrderPaymentStatus(orderId, paymentId, client) {
  const { rows } = await client.query(
    `SELECT p.gateway_amount_paise,
            COALESCE((SELECT SUM(amount_paise) FROM return_refunds
                      WHERE payment_id = p.id AND status = 'PROCESSED'), 0)::BIGINT AS refunded
     FROM payments p WHERE p.id = $1`,
    [paymentId],
  );
  const { gateway_amount_paise: captured, refunded } = rows[0];
  const refundedNum = Number(refunded);
  if (refundedNum <= 0) return;
  const status = refundedNum >= Number(captured) ? "REFUNDED" : "PARTIALLY_REFUNDED";
  await client.query(
    "UPDATE orders SET payment_status = $2, updated_at = NOW() WHERE id = $1",
    [orderId, status],
  );
}

module.exports = {
  getPublishedPolicy,
  getLatestPolicy,
  createPolicyVersion,
  listPolicyVersions,
  getPolicyVersion,
  findOrderForLookup,
  getOrderSummary,
  getItemsWithEligibility,
  lockOrderRow,
  getVariantForExchange,
  getReplacementOptions,
  insertRequest,
  insertRequestItem,
  insertEvent,
  lockRequest,
  setStatus,
  listForUser,
  getById,
  getEvents,
  getRefunds,
  listAdmin,
  counts,
  getActiveShipment,
  insertShipment,
  updateShipmentStatus,
  upsertInspection,
  getItemsForRefund,
  getOrderLines,
  getRequestItemsWithPrior,
  saveRefundCalculation,
  setTransportCharge,
  insertChargeHistory,
  replaceTransportCharge,
  getChargeHistory,
  hasAnyRefund,
  getNotifications,
  getCapturedPayment,
  committedRefundPaise,
  insertRefund,
  countRefundAttempts,
  updateRefund,
  lockRefund,
  findRefundByGatewayId,
  findRefundByIdempotencyKey,
  refundsOfRequest,
  syncOrderPaymentStatus,
};
