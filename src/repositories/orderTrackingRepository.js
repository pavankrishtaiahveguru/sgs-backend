const pool = require("../config/database");
const AppError = require("../utils/appError");
const { assertOrderCarrier } = require("../utils/orderCarrier");

const statusRank = {
  PENDING: -1,
  ORDER_PLACED: 0,
  CONFIRMED: 1,
  PROCESSING: 2,
  SHIPPED: 3,
  OUT_FOR_DELIVERY: 4,
  DELIVERED: 5,
};

async function getTrackingDetails(orderId, { admin = false } = {}) {
  const [timelineResult, shipmentResult, eventsResult] = await Promise.all([
    pool.query(
      `SELECT id, status, source, description, reason, actor_id, event_timestamp
       FROM order_status_history
       WHERE order_id = $1
       ORDER BY event_timestamp, created_at`,
      [orderId],
    ),
    pool.query(
      `SELECT s.id, s.provider, s.carrier_service, s.service_name,
              s.external_order_reference, s.shipment_reference,
              s.awb, s.creation_status, s.shipment_created_at,
              s.pickup_status, s.tracking_url, s.last_synced_at,
              s.latest_status_type, s.latest_status, s.latest_location,
              s.latest_event_timestamp,
              s.latest_exception_message, s.last_error,
              s.package_weight_kg, s.package_length_cm,
              s.package_width_cm, s.package_height_cm,
              s.chargeable_weight_kg, s.label_file_path,
              s.cancellation_status, s.cancelled_at,
              s.updated_at,
              (
                s.creation_status = 'UNKNOWN' OR (
                  s.creation_status = 'IN_PROGRESS'
                  AND s.updated_at <= NOW() - INTERVAL '10 minutes'
                )
              ) AS resolution_ready,
              p.id AS pickup_request_id, p.status AS pickup_request_status,
              p.pickup_location, p.pickup_date, p.pickup_time, p.expected_package_count,
              p.provider_reference
       FROM order_shipments s
       LEFT JOIN delhivery_pickup_requests p ON p.id = s.pickup_request_id
       WHERE s.order_id = $1
       LIMIT 1`,
      [orderId],
    ),
    pool.query(
      `SELECT id, delhivery_status_type, delhivery_status, delhivery_event_code,
              normalized_status, location, event_timestamp, received_at,
              is_exception, customer_message
       FROM shipment_tracking_events
       WHERE order_id = $1
       ORDER BY event_timestamp DESC, received_at DESC
       LIMIT 25`,
      [orderId],
    ),
  ]);
  const shipment = shipmentResult.rows[0] || null;
  if (!admin) {
    // Admin reasons and actor IDs are internal and never sent to customers.
    for (const entry of timelineResult.rows) {
      delete entry.reason;
      delete entry.actor_id;
    }
  }
  if (shipment && !admin) {
    delete shipment.last_error;
    delete shipment.external_order_reference;
    delete shipment.shipment_reference;
    delete shipment.pickup_request_id;
    delete shipment.pickup_request_status;
    delete shipment.pickup_location;
    delete shipment.pickup_date;
    delete shipment.pickup_time;
    delete shipment.expected_package_count;
    delete shipment.provider_reference;
  }
  return {
    timeline: timelineResult.rows,
    shipment,
    tracking_events: eventsResult.rows,
  };
}

async function getShipmentOrder(orderId) {
  const { rows } = await pool.query(
    `SELECT o.id, o.order_number, o.payment_status, o.shipping_status,
            o.total_amount, o.package_weight_grams, o.shipping_address,
            o.shipping_carrier, o.shipping_service, o.delivery_method,
            COALESCE(
              o.payment_method,
              (
                SELECT p.method
                FROM payments p
                WHERE p.order_id = o.id
                  AND p.status = 'CAPTURED'
                  AND p.method IS NOT NULL
                ORDER BY p.updated_at DESC, p.id DESC
                LIMIT 1
              )
            ) AS payment_method,
            os.id AS shipment_id,
            COALESCE(u.name, o.guest_name, o.shipping_address->>'recipient_name') AS customer_name,
            COALESCE(u.mobile, o.guest_mobile, o.shipping_address->>'mobile') AS customer_mobile,
            COALESCE(
              json_agg(
                json_build_object(
                  'product_name', oi.product_name,
                  'variant_name', oi.variant_name,
                  'quantity', oi.quantity
                ) ORDER BY oi.id
              ) FILTER (WHERE oi.id IS NOT NULL),
              '[]'::JSON
            ) AS items
     FROM orders o
     LEFT JOIN users u ON u.id = o.user_id
     LEFT JOIN order_items oi ON oi.order_id = o.id
     LEFT JOIN order_shipments os ON os.order_id = o.id
     WHERE o.id = $1
     GROUP BY o.id, u.name, u.mobile, os.id
     LIMIT 1`,
    [orderId],
  );
  return rows[0] || null;
}

async function reserveShipmentCreation(orderId, requestFingerprint) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      `SELECT id, order_number, payment_status, shipping_status,
              shipping_carrier, shipping_service, delivery_method
       FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = orderRows[0];
    if (!order) throw new AppError("Order not found.", 404);
    assertOrderCarrier(order, "DELHIVERY");
    if (order.payment_status !== "PAID") {
      throw new AppError("A Delhivery shipment can only be created for a paid order.", 409);
    }
    if (!["CONFIRMED", "PROCESSING"].includes(order.shipping_status)) {
      throw new AppError("This order is not eligible for shipment creation.", 409);
    }
    const { rows: existingRows } = await client.query(
      "SELECT creation_status, provider FROM order_shipments WHERE order_id = $1 FOR UPDATE",
      [orderId],
    );
    if (existingRows[0] && existingRows[0].provider !== "DELHIVERY") {
      throw new AppError(
        "This order already has a shipment record with another delivery partner.",
        409,
      );
    }
    if (
      existingRows[0] &&
      existingRows[0].creation_status !== "FAILED"
    ) {
      throw new AppError(
        existingRows[0].creation_status === "UNKNOWN"
          ? "The previous shipment request has an unknown outcome. Refresh tracking before taking further action."
          : "A shipment has already been created or is being created for this order.",
        409,
      );
    }
    if (existingRows[0]?.creation_status === "FAILED") {
      const { rows } = await client.query(
        `UPDATE order_shipments
         SET creation_status = 'IN_PROGRESS',
             request_fingerprint = $2,
             last_error = NULL,
             updated_at = NOW()
         WHERE order_id = $1 AND creation_status = 'FAILED'
         RETURNING id, order_id`,
        [orderId, requestFingerprint],
      );
      if (!rows[0]) throw new AppError("Shipment retry state changed.", 409);
      await client.query("COMMIT");
      return { ...rows[0], order_number: order.order_number };
    }
    const { rows } = await client.query(
      `INSERT INTO order_shipments (
         order_id, external_order_reference, creation_status, request_fingerprint
       )
       VALUES ($1, $2, 'IN_PROGRESS', $3)
       RETURNING id, order_id`,
      [order.id, order.order_number, requestFingerprint],
    );
    await client.query("COMMIT");
    return { ...rows[0], order_number: order.order_number };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function finishShipmentCreation(shipmentId, { awb, shipmentReference, trackingUrl }) {
  const { rows } = await pool.query(
    `UPDATE order_shipments
     SET creation_status = 'CREATED',
         awb = $2,
         shipment_reference = $3,
         tracking_url = $4,
         shipment_created_at = NOW(),
         last_synced_at = NOW(),
         last_error = NULL,
         updated_at = NOW()
     WHERE id = $1 AND creation_status = 'IN_PROGRESS'
     RETURNING id, order_id, awb, shipment_reference, tracking_url,
               creation_status, shipment_created_at`,
    [shipmentId, awb, shipmentReference || null, trackingUrl || null],
  );
  if (!rows[0]) throw new AppError("Shipment state changed before it could be saved.", 409);
  return rows[0];
}

async function markShipmentOutcomeUnknown(shipmentId, message) {
  await pool.query(
    `UPDATE order_shipments
     SET creation_status = 'UNKNOWN',
         last_error = $2,
         updated_at = NOW()
     WHERE id = $1 AND creation_status = 'IN_PROGRESS'`,
    [shipmentId, message],
  );
}

async function resolveUnknownShipment(orderId, adminId, { awb, reason }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT s.id, s.creation_status, s.updated_at, o.shipping_status
       FROM order_shipments s
       JOIN orders o ON o.id = s.order_id
       WHERE s.order_id = $1 AND s.provider = 'DELHIVERY'
       FOR UPDATE OF s, o`,
      [orderId],
    );
    const shipment = rows[0];
    if (!shipment) throw new AppError("Shipment not found.", 404);
    if (!["UNKNOWN", "IN_PROGRESS"].includes(shipment.creation_status)) {
      throw new AppError("Only an unresolved shipment attempt can be reconciled.", 409);
    }
    if (
      shipment.creation_status === "IN_PROGRESS" &&
      Date.now() - new Date(shipment.updated_at).getTime() < 10 * 60 * 1000
    ) {
      throw new AppError("Wait ten minutes after the shipment request before manually resolving its outcome.", 409);
    }
    const nextStatus = awb ? "CREATED" : "FAILED";
    await client.query(
      `UPDATE order_shipments
       SET creation_status = $2,
           awb = $3,
           shipment_created_at = CASE WHEN $2 = 'CREATED' THEN NOW() ELSE NULL END,
           last_error = $4,
           updated_at = NOW()
       WHERE id = $1`,
      [shipment.id, nextStatus, awb || null, awb ? null : reason],
    );
    await insertOrderStatusHistory({
      orderId,
      status: shipment.shipping_status,
      source: "ADMIN",
      description: awb
        ? "Unresolved Delhivery request matched to an existing waybill."
        : "Unresolved Delhivery request confirmed not created by the carrier.",
      actorId: adminId,
      reason,
    }, client);
    await client.query("COMMIT");
    return {
      id: shipment.id,
      order_id: orderId,
      creation_status: nextStatus,
      awb: awb || null,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getShipmentByOrderId(orderId, provider = null) {
  const { rows } = await pool.query(
    `SELECT s.*, p.status AS pickup_request_status, p.pickup_date,
            p.pickup_time, p.expected_package_count, p.provider_reference
     FROM order_shipments s
     LEFT JOIN delhivery_pickup_requests p ON p.id = s.pickup_request_id
     WHERE s.order_id = $1
       AND ($2::text IS NULL OR s.provider = $2::text)
     LIMIT 1`,
    [orderId, provider],
  );
  return rows[0] || null;
}

async function createPickupBatch({ pickupLocation, pickupDate, pickupTime, adminId }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`delhivery-pickup:${pickupLocation}`],
    );
    const { rows: activeRows } = await client.query(
      `SELECT id FROM delhivery_pickup_requests
       WHERE pickup_location = $1
         AND status IN ('REQUESTING', 'CREATED', 'UNKNOWN')
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [pickupLocation],
    );
    if (activeRows[0]) {
      throw new AppError(
        "A Delhivery pickup request is already open for this pickup location. Wait for its pickup scans before creating another.",
        409,
      );
    }
    const { rows: shipmentRows } = await client.query(
      `SELECT s.id, s.order_id
       FROM order_shipments s
       JOIN orders o ON o.id = s.order_id
       WHERE s.creation_status = 'CREATED'
         AND s.pickup_status = 'NOT_REQUESTED'
         AND o.payment_status IN ('PAID', 'PARTIALLY_REFUNDED')
         AND o.shipping_status NOT IN ('CANCELLED', 'RETURNED', 'DELIVERED')
       ORDER BY s.created_at, s.id
       FOR UPDATE OF s`,
    );
    if (shipmentRows.length === 0) {
      throw new AppError("There are no eligible manifested shipments awaiting pickup.", 409);
    }
    const { rows: requestRows } = await client.query(
      `INSERT INTO delhivery_pickup_requests (
         pickup_location, pickup_date, pickup_time, expected_package_count, created_by
       )
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, pickup_date, pickup_time, expected_package_count, status`,
      [pickupLocation, pickupDate, pickupTime, shipmentRows.length, adminId],
    );
    const pickupRequest = requestRows[0];
    const shipmentIds = shipmentRows.map((shipment) => shipment.id);
    await client.query(
      `UPDATE order_shipments
       SET pickup_request_id = $1, pickup_status = 'REQUESTING', updated_at = NOW()
       WHERE id = ANY($2::UUID[])`,
      [pickupRequest.id, shipmentIds],
    );
    await client.query("COMMIT");
    return { ...pickupRequest, shipmentIds };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updatePickupBatch(pickupRequestId, status, providerReference = null) {
  await pool.query(
    `UPDATE delhivery_pickup_requests
     SET status = $2,
         provider_reference = COALESCE($3, provider_reference),
         updated_at = NOW()
     WHERE id = $1`,
    [pickupRequestId, status, providerReference],
  );
  await pool.query(
    `UPDATE order_shipments
     SET pickup_status = CASE
           WHEN $2 = 'CREATED' THEN 'REQUESTED'
           WHEN $2 = 'UNKNOWN' THEN 'UNKNOWN'
           ELSE pickup_status
         END,
         updated_at = NOW()
     WHERE pickup_request_id = $1`,
    [pickupRequestId, status],
  );
}

async function markShipmentSynced(orderId) {
  await pool.query(
    "UPDATE order_shipments SET last_synced_at = NOW(), updated_at = NOW() WHERE order_id = $1",
    [orderId],
  );
}

async function insertUnmatchedEvent({ awb, fingerprint, reason, rawPayload }) {
  const { rowCount } = await pool.query(
    `INSERT INTO delhivery_unmatched_events (awb, event_fingerprint, reason, raw_payload)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_fingerprint) DO NOTHING`,
    [awb || null, fingerprint, reason, JSON.stringify(rawPayload)],
  );
  return rowCount > 0;
}

async function getUnmatchedEventsByAwb(awb) {
  const { rows } = await pool.query(
    `SELECT id, raw_payload
     FROM delhivery_unmatched_events
     WHERE awb = $1 AND reason = 'UNMATCHED_AWB'
     ORDER BY received_at, id
     LIMIT 100`,
    [awb],
  );
  return rows;
}

async function markUnmatchedEventReconciled(eventId) {
  await pool.query(
    `UPDATE delhivery_unmatched_events
     SET reason = 'RECONCILED'
     WHERE id = $1 AND reason = 'UNMATCHED_AWB'`,
    [eventId],
  );
}

async function applyTrackingEvent(event) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: shipmentRows } = await client.query(
      `SELECT s.id, s.order_id, s.pickup_request_id, s.pickup_status, s.awb,
              o.payment_status, o.shipping_status
       FROM order_shipments s
       JOIN orders o ON o.id = s.order_id
       WHERE s.awb = $1 AND s.provider = 'DELHIVERY'
       FOR UPDATE OF s, o`,
      [event.awb],
    );
    const shipment = shipmentRows[0];
    if (!shipment) {
      await client.query("ROLLBACK");
      return { matched: false };
    }

    const { rows: insertedRows } = await client.query(
      `INSERT INTO shipment_tracking_events (
         order_id, shipment_id, awb, external_event_id, event_fingerprint,
         delhivery_status_type, delhivery_status, delhivery_event_code,
         normalized_status, location, event_timestamp, is_exception,
         customer_message, raw_payload
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (event_fingerprint) DO NOTHING
       RETURNING id`,
      [
        shipment.order_id,
        shipment.id,
        event.awb,
        event.externalEventId,
        event.fingerprint,
        event.statusType,
        event.status,
        event.eventCode,
        event.normalizedStatus,
        event.location,
        event.eventTimestamp,
        event.isException,
        event.customerMessage,
        JSON.stringify(event.rawPayload),
      ],
    );
    if (!insertedRows[0]) {
      await client.query("COMMIT");
      return { matched: true, duplicate: true, status: shipment.shipping_status };
    }

    await client.query(
      `UPDATE order_shipments
       SET latest_status_type = $2,
           latest_status = $3,
           latest_location = $4,
           latest_event_timestamp = $5,
           latest_exception_message = CASE WHEN $6 THEN $7 ELSE NULL END,
           last_synced_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
         AND (latest_event_timestamp IS NULL OR latest_event_timestamp <= $8)`,
      [
        shipment.id,
        event.statusType,
        event.status,
        event.location,
        event.eventTimestamp,
        event.isException,
        event.customerMessage,
        event.eventTimestamp,
      ],
    );

    let orderStatus = shipment.shipping_status;
    const previousRank = statusRank[orderStatus] ?? -1;
    const nextRank = statusRank[event.normalizedStatus] ?? -1;
    const paymentAllowsProgress =
      shipment.payment_status === "PAID" ||
      shipment.payment_status === "PARTIALLY_REFUNDED";
    const currentStatusAllowsProgress =
      !["CANCELLED", "RETURNED"].includes(orderStatus) &&
      shipment.payment_status !== "REFUNDED";
    if (
      event.normalizedStatus &&
      nextRank > previousRank &&
      paymentAllowsProgress &&
      currentStatusAllowsProgress
    ) {
      orderStatus = event.normalizedStatus;
      await client.query(
        "UPDATE orders SET shipping_status = $2, updated_at = NOW() WHERE id = $1",
        [shipment.order_id, orderStatus],
      );
      await client.query(
        `INSERT INTO order_status_history (
           order_id, status, source, description, event_timestamp, source_key, metadata
         )
         VALUES ($1, $2, 'DELHIVERY', $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [
          shipment.order_id,
          orderStatus,
          event.customerMessage || event.status,
          event.eventTimestamp,
          `delhivery:${event.fingerprint}`,
          JSON.stringify({ status_type: event.statusType, event_code: event.eventCode }),
        ],
      );
    }

    if (
      shipment.pickup_request_id &&
      event.normalizedStatus &&
      nextRank >= statusRank.SHIPPED
    ) {
      await client.query(
        `UPDATE order_shipments
         SET pickup_status = 'COMPLETED', updated_at = NOW()
         WHERE id = $1`,
        [shipment.id],
      );
      await client.query(
        `UPDATE delhivery_pickup_requests p
         SET status = 'COMPLETED', completed_at = NOW(), updated_at = NOW()
         WHERE p.id = $1
           AND NOT EXISTS (
             SELECT 1 FROM order_shipments s
             WHERE s.pickup_request_id = p.id AND s.pickup_status <> 'COMPLETED'
           )`,
        [shipment.pickup_request_id],
      );
    }

    await client.query("COMMIT");
    return { matched: true, duplicate: false, status: orderStatus };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getCurrentOrderStatus(orderId) {
  const { rows } = await pool.query(
    "SELECT shipping_status, payment_status FROM orders WHERE id = $1",
    [orderId],
  );
  return rows[0] || null;
}

module.exports = {
  getTrackingDetails,
  getShipmentOrder,
  reserveShipmentCreation,
  finishShipmentCreation,
  markShipmentOutcomeUnknown,
  resolveUnknownShipment,
  getShipmentByOrderId,
  createPickupBatch,
  updatePickupBatch,
  markShipmentSynced,
  insertUnmatchedEvent,
  getUnmatchedEventsByAwb,
  markUnmatchedEventReconciled,
  applyTrackingEvent,
  getCurrentOrderStatus,
};
