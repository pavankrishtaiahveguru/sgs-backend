// Central email notification service (transactional outbox).
//
// Business code calls the on*() hooks INSIDE the transaction that persists the
// business change. A hook only inserts an idempotent outbox row, guarded by a
// savepoint so a notification problem can never roll back the business
// operation. A separate dispatcher sends queued rows after commit, so email
// failures never affect orders, shipments, refunds or returns.
const pool = require("../config/database");
const { env } = require("../config/env");
const transport = require("./emailTransport");
const templates = require("./emailTemplates");

const MAX_ATTEMPTS = 5;
// Seconds to wait before retrying when Resend refuses for a reason outside the message.
// Time-sensitive emails that must not be sent late. Age is measured from when the
// notification was queued (its created_at). Only these templates expire: order,
// payment, refund, return and exchange emails have no defined expiry and are
// always sent, however long the queue was blocked. The windows are business
// rules chosen to match the copy of each email ("out for delivery today", a
// delivery attempt that "may be attempted again").
const HOUR = 3600;
const EXPIRY_RULES = Object.freeze({
  ORDER_OUT_FOR_DELIVERY: { maxAgeSeconds: 12 * HOUR, label: "out-for-delivery" },
  REPLACEMENT_OUT_FOR_DELIVERY: { maxAgeSeconds: 12 * HOUR, label: "out-for-delivery" },
  DELIVERY_FAILED: { maxAgeSeconds: 24 * HOUR, label: "delivery-attempt-failed" },
  REPLACEMENT_DELIVERY_FAILED: { maxAgeSeconds: 24 * HOUR, label: "delivery-attempt-failed" },
});
const EXPIRY_KEYS = Object.keys(EXPIRY_RULES);
const EXPIRY_SECONDS = EXPIRY_KEYS.map((key) => EXPIRY_RULES[key].maxAgeSeconds);
// SQL fragment: true when the row's template has a rule and the row is past it.
// Uses the database clock so every worker agrees.
const expiredCondition = (alias, keys, seconds) =>
  `EXISTS (SELECT 1 FROM unnest(${keys}::text[], ${seconds}::int[]) AS rule(key, max_age)
           WHERE rule.key = ${alias}.template_key
             AND ${alias}.created_at + rule.max_age * INTERVAL '1 second' <= NOW())`;

const BLOCKED_RETRY_SECONDS = { ERATELIMIT: 60, EQUOTA: 3600, EAUTH: 1800, ESENDER: 1800, EMAIL_NOT_CONFIGURED: 1800 };
const STAGE_RANK = { ORDER_PLACED: 0, CONFIRMED: 1, PROCESSING: 2, SHIPPED: 3, OUT_FOR_DELIVERY: 4, DELIVERED: 5 };
const CARRIER_LABELS = { DELHIVERY: "Delhivery Surface", DTDC: "DTDC Standard", RAPIDO: "Rapido (local delivery)" };

const CATEGORY_LABELS = {
  WRONG_DAMAGED: "Wrong or damaged item",
  CUSTOMER_RETURN: "Return",
  EXCHANGE: "Exchange",
};
const ISSUE_LABELS = {
  WRONG_ITEM: "Wrong item received",
  DAMAGED_ITEM: "Damaged item received",
  DEFECTIVE_ITEM: "Defective product received",
};

// Request times are stored in UTC and shown to customers in Indian time.
function formatInstant(value) {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${new Intl.DateTimeFormat("en-IN", {
    day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata",
  }).format(date)} IST`;
}

// Customer-facing rows built only from the stored calculation snapshot.
function breakdownRows(calc) {
  if (!calc || typeof calc !== "object") return [];
  const rows = [["Item amount", paise(calc.original_item_paise)]];
  if (calc.allocated_discount_paise > 0) rows.push(["Discount allocated", `- ${paise(calc.allocated_discount_paise)}`]);
  if (calc.status !== "COMPUTED") {
    rows.push(["Final refund", "Will be confirmed by our team"]);
    return rows;
  }
  if (calc.transport_payer === "STORE") {
    if (calc.recorded_transport_charge_paise > 0) rows.push(["Transport paid by SGS", paise(calc.recorded_transport_charge_paise)]);
    rows.push(["Customer transport deduction", paise(0)]);
  } else {
    rows.push(["Return transport deduction", `- ${paise(calc.customer_transport_deduction_paise)}`]);
  }
  rows.push(["Final refund amount", paise(calc.final_refund_paise)]);
  return rows;
}

const inr = (value) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(Number(value) || 0);
const paise = (value) => inr(Number(value) / 100);

async function guarded(client, work) {
  let savepoint = false;
  try {
    await client.query("SAVEPOINT notification_hook");
    savepoint = true;
  } catch {
    savepoint = false;
  }
  try {
    const result = await work();
    if (savepoint) await client.query("RELEASE SAVEPOINT notification_hook");
    return result;
  } catch (error) {
    if (savepoint) {
      await client.query("ROLLBACK TO SAVEPOINT notification_hook").catch(() => {});
    }
    console.error("Notification hook failed; business operation unaffected.", {
      errorCode: error.code || error.name,
    });
    return null;
  }
}

let kickTimer = null;
let autoProcess = true;
// Tests turn the post-enqueue background run off so an unfiltered run cannot
// claim rows that belong to other tests; production leaves it on.
function setAutoProcessForTests(enabled) {
  autoProcess = Boolean(enabled);
}
function kick() {
  if (!autoProcess || kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    processDue().catch(() => {});
  }, 750);
  kickTimer.unref?.();
}

async function customerEmailForOrder(orderId, client) {
  const { rows } = await client.query(
    `SELECT COALESCE(u.email, o.shipping_address->>'guest_email') AS email
     FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
    [orderId],
  );
  return rows[0]?.email || null;
}

// Inserts one outbox row. Safe to call repeatedly: the idempotency key is unique.
async function enqueue(client, { key, template, recipientType = "CUSTOMER", orderId = null, requestId = null, refundId = null, context = {} }) {
  let email = null;
  let skip = null;
  if (recipientType === "ADMIN") {
    email = env.adminNotificationEmail || env.adminEmail || null;
    if (!email) skip = "NO_ADMIN_RECIPIENT";
  } else if (orderId) {
    email = await customerEmailForOrder(orderId, client);
    if (!email) skip = "NO_RECIPIENT";
  } else {
    skip = "NO_RECIPIENT";
  }
  const { rows } = await client.query(
    `INSERT INTO email_notifications (
       idempotency_key, template_key, recipient_type, recipient_email, order_id,
       request_id, refund_id, context, status, skip_reason
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      key,
      template,
      recipientType,
      email,
      orderId,
      requestId,
      refundId,
      JSON.stringify(context),
      skip ? "SKIPPED" : "PENDING",
      skip,
    ],
  );
  if (rows[0] && !skip) kick();
  return Boolean(rows[0]);
}

/* ------------------------------ business hooks ----------------------------- */

async function onOrderStatus(client, { orderId, status, source, sourceKey, metadata }) {
  return guarded(client, async () => {
    const { rows } = await client.query(
      "SELECT shipping_status, payment_status, exchange_request_id FROM orders WHERE id = $1",
      [orderId],
    );
    const order = rows[0];
    if (!order) return;
    const meta = metadata || {};
    const rank = STAGE_RANK[status];
    // Never announce a stage the order has already moved past (late/backfilled scans).
    if (rank !== undefined && (STAGE_RANK[order.shipping_status] ?? -1) > rank) return;
    if (order.shipping_status === "CANCELLED" && status !== "CANCELLED") return;
    const replacement = Boolean(order.exchange_request_id);
    const base = { orderId, requestId: replacement ? order.exchange_request_id : null };

    if (meta.event_type === "DELIVERY_FAILED") {
      await enqueue(client, {
        ...base,
        key: `order:${orderId}:DELIVERY_FAILED:${sourceKey || "attempt"}`,
        template: replacement ? "REPLACEMENT_DELIVERY_FAILED" : "DELIVERY_FAILED",
      });
      return;
    }
    if (source === "DELHIVERY" && status === "OUT_FOR_DELIVERY" && !env.delhiveryDispatchedEmailsOutForDelivery) {
      return; // "Dispatched" is not a verified Out-for-Delivery signal
    }
    const orderMap = {
      CONFIRMED: "ORDER_CONFIRMED",
      PROCESSING: "ORDER_PROCESSING",
      SHIPPED: "ORDER_SHIPPED",
      OUT_FOR_DELIVERY: "ORDER_OUT_FOR_DELIVERY",
      DELIVERED: "ORDER_DELIVERED",
      CANCELLED: "ORDER_CANCELLED",
    };
    const replacementMap = {
      SHIPPED: "REPLACEMENT_SHIPPED",
      OUT_FOR_DELIVERY: "REPLACEMENT_OUT_FOR_DELIVERY",
      DELIVERED: "REPLACEMENT_DELIVERED",
    };
    const template = (replacement ? replacementMap : orderMap)[status];
    if (!template) return;
    if (template === "ORDER_CONFIRMED" && !String(sourceKey || "").startsWith("payment-confirmed:")) return;
    await enqueue(client, { ...base, key: `order:${orderId}:${template}`, template });
    if (template === "ORDER_CONFIRMED") {
      const paymentId = String(sourceKey).split(":")[1];
      await enqueue(client, { ...base, key: `payment:${paymentId}:SUCCESS`, template: "PAYMENT_SUCCESSFUL" });
      await enqueue(client, { ...base, key: `admin:order-paid:${orderId}`, template: "ADMIN_ORDER_PAID", recipientType: "ADMIN" });
    }
  });
}

function classifyCourierException({ statusType, status, message }) {
  const type = String(statusType || "").toUpperCase();
  const text = `${status || ""} ${message || ""}`.toLowerCase().replace(/\s+/g, " ").trim();
  if (/cancel|\blost\b/.test(text)) return null;
  if (/returned to origin|rto delivered/.test(text) || (type === "DL" && String(status || "").toLowerCase().trim() === "rto")) {
    return "RETURNED_TO_ORIGIN";
  }
  if (type === "RT" || /\brto\b|return/.test(text)) return "RETURNING_TO_ORIGIN";
  if (/\b(not|non|un)[\s-]*deliver/.test(text) || /delivery attempted|\bndr\b|attempt/.test(text)) return "DELIVERY_FAILED";
  return null;
}

async function onTrackingException(client, { orderId, shipmentId, eventId, statusType, status, message, eventTimestamp }) {
  return guarded(client, async () => {
    const kind = classifyCourierException({ statusType, status, message });
    if (!kind) return;
    const { rows } = await client.query(
      "SELECT shipping_status, exchange_request_id FROM orders WHERE id = $1",
      [orderId],
    );
    const order = rows[0];
    if (!order || ["DELIVERED", "CANCELLED", "RETURNED"].includes(order.shipping_status)) return;
    // Older than something we already know about -> would contradict the latest state.
    const { rows: newer } = await client.query(
      `SELECT 1 FROM shipment_tracking_events
       WHERE shipment_id = $1 AND id <> $2 AND event_timestamp > $3 LIMIT 1`,
      [shipmentId, eventId, eventTimestamp],
    );
    if (newer.length) return;
    const replacement = Boolean(order.exchange_request_id);
    let template = kind;
    let key = `order:${orderId}:${kind}`;
    if (kind === "DELIVERY_FAILED") {
      const day = new Date(new Date(eventTimestamp).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
      key = `order:${orderId}:DELIVERY_FAILED:${day}`;
      if (replacement) template = "REPLACEMENT_DELIVERY_FAILED";
    } else if (replacement) {
      return; // no replacement-specific return-to-origin email
    }
    await enqueue(client, { key, template, orderId, requestId: replacement ? order.exchange_request_id : null });
  });
}

async function onPaymentFailed(client, { paymentId }) {
  return guarded(client, async () => {
    const { rows } = await client.query(
      `SELECT p.order_id, o.payment_status FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.id = $1`,
      [paymentId],
    );
    if (!rows[0] || rows[0].payment_status === "PAID") return;
    await enqueue(client, { key: `payment:${paymentId}:FAILED`, template: "PAYMENT_FAILED", orderId: rows[0].order_id });
  });
}

const RETURN_EVENT_TEMPLATES = {
  SUBMITTED: "REQUEST_RECEIVED",
  APPROVED: "REQUEST_APPROVED",
  REJECTED: "REQUEST_REJECTED",
  RETURN_SHIPMENT_ARRANGED: "RETURN_PICKUP_ARRANGED",
  RETURN_PICKED_UP: "RETURN_IN_TRANSIT",
  RETURN_IN_TRANSIT: "RETURN_IN_TRANSIT",
  RETURN_PICKUP_FAILED: "RETURN_PICKUP_FAILED",
  RETURN_RECEIVED: "RETURN_RECEIVED",
  REPLACEMENT_PROCESSING: "EXCHANGE_REPLACEMENT_PROCESSING",
  REPLACEMENT_DISPATCH_FAILED: "EXCHANGE_REPLACEMENT_DISPATCH_FAILED",
  EXCHANGE_COMPLETED: "EXCHANGE_COMPLETED",
  REFUND_INITIATED: "REFUND_PROCESSING",
  REFUND_CONFIRMED: "REFUND_COMPLETED",
  REFUND_FAILED: "REFUND_FAILED",
  REFUND_RECONCILED_NOT_FOUND: "REFUND_FAILED",
};

async function onReturnEvent(client, event) {
  return guarded(client, async () => {
    let template = RETURN_EVENT_TEMPLATES[event.eventType];
    if (event.eventType === "INSPECTED") {
      template = event.toStatus === "INSPECTION_APPROVED" ? "INSPECTION_APPROVED" : event.toStatus === "INSPECTION_REJECTED" ? "INSPECTION_REJECTED" : null;
    }
    if (!template) return; // internal/unmapped events never email
    const { rows } = await client.query(
      "SELECT order_id, refund_calculation FROM return_requests WHERE id = $1",
      [event.requestId],
    );
    if (!rows[0]) return;
    const orderId = rows[0].order_id;
    const base = { orderId, requestId: event.requestId };
    const refundId = event.metadata?.refund_id || null;
    let key;
    if (template.startsWith("REFUND_")) {
      if (!refundId) return;
      key = `refund:${refundId}:${template}`;
    } else {
      const { rows: counted } = await client.query(
        "SELECT COUNT(*)::INTEGER AS n FROM return_request_events WHERE request_id = $1 AND event_type = $2",
        [event.requestId, event.eventType],
      );
      key = `request:${event.requestId}:${event.eventType}:${counted[0].n}`;
    }
    const context = {};
    if (template === "REQUEST_APPROVED") {
      if (event.customerVisible !== false && event.note) context.note = event.note;
      // The refund arithmetic as it stood at approval, so a later change never
      // rewrites what the customer was told.
      if (rows[0].refund_calculation) context.refund_calculation = rows[0].refund_calculation;
    }
    await enqueue(client, { ...base, refundId, key, template, context });
    if (template === "REQUEST_RECEIVED") {
      await enqueue(client, { ...base, key: `${key}:admin`, template: "ADMIN_REQUEST_RECEIVED", recipientType: "ADMIN" });
    }
    if (template === "REFUND_FAILED") {
      await enqueue(client, { ...base, refundId, key: `${key}:admin`, template: "ADMIN_REFUND_FAILED", recipientType: "ADMIN" });
    }
  });
}

/* -------------------------------- dispatcher ------------------------------- */

async function loadContext(row) {
  const ctx = { ...(row.context || {}) };
  let orderId = row.order_id;
  let request = null;
  if (row.request_id) {
    const { rows } = await pool.query(
      `SELECT r.reference, r.request_type, r.rejection_reason, r.replacement_order_id, r.order_id,
              r.request_category, r.issue_type, r.requested_at, r.admin_decision_at,
              ro.order_number AS replacement_order_number
       FROM return_requests r LEFT JOIN orders ro ON ro.id = r.replacement_order_id WHERE r.id = $1`,
      [row.request_id],
    );
    request = rows[0] || null;
    if (request) {
      ctx.reference = request.reference;
      ctx.request_type = request.request_type;
      ctx.rejection_reason = request.rejection_reason || undefined;
      ctx.replacement_order_number = request.replacement_order_number || undefined;
      ctx.category = request.request_category || undefined;
      ctx.category_label = CATEGORY_LABELS[request.request_category] || undefined;
      ctx.issue_label = ISSUE_LABELS[request.issue_type] || undefined;
      ctx.submitted_at_text = formatInstant(request.requested_at);
      ctx.decision_at_text = formatInstant(request.admin_decision_at);
      if (ctx.refund_calculation) ctx.breakdown_rows = breakdownRows(ctx.refund_calculation);
    }
  }
  if (orderId) {
    const { rows } = await pool.query(
      `SELECT o.order_number, o.created_at, o.total_amount, o.shipping_carrier, o.exchange_request_id,
              COALESCE(u.name, o.guest_name) AS customer_name,
              (SELECT p.method FROM payments p WHERE p.order_id = o.id AND p.status = 'CAPTURED'
                 ORDER BY p.created_at DESC LIMIT 1) AS method,
              (SELECT s.awb FROM order_shipments s WHERE s.order_id = o.id AND s.awb IS NOT NULL
                 ORDER BY s.created_at DESC LIMIT 1) AS awb
       FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
      [orderId],
    );
    const order = rows[0];
    if (order) {
      ctx.order_id = orderId;
      ctx.customer_name = order.customer_name || undefined;
      ctx.order_date = new Date(order.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
      ctx.total = inr(order.total_amount);
      ctx.carrier_label = CARRIER_LABELS[order.shipping_carrier] || undefined;
      ctx.tracking_number = order.awb || undefined;
      if (order.exchange_request_id) {
        // Replacement orders are exchanges: no payment or price shown.
        ctx.payment_method = undefined;
        ctx.total = undefined;
        ctx.replacement_order_number = order.order_number;
        if (!request) {
          const { rows: orig } = await pool.query(
            `SELECT r.reference, r.request_type, oo.order_number AS original_number FROM return_requests r
             JOIN orders oo ON oo.id = r.order_id WHERE r.id = $1`,
            [order.exchange_request_id],
          );
          ctx.reference = orig[0]?.reference;
          ctx.request_type = orig[0]?.request_type;
          ctx.order_number = orig[0]?.original_number;
        }
      } else {
        ctx.order_number = order.order_number;
        ctx.payment_method = order.method ? order.method.charAt(0).toUpperCase() + order.method.slice(1) : "Online payment";
      }
    }
    if (request) {
      const { rows: orig } = await pool.query("SELECT order_number FROM orders WHERE id = $1", [request.order_id]);
      ctx.order_number = orig[0]?.order_number || ctx.order_number;
    }
    const itemOrder = request ? request.order_id : orderId;
    const { rows: items } = request
      ? await pool.query(
          `SELECT oi.product_name AS name, oi.variant_name AS variant, ri.quantity
           FROM return_request_items ri JOIN order_items oi ON oi.id = ri.order_item_id WHERE ri.request_id = $1`,
          [row.request_id],
        )
      : await pool.query(
          "SELECT product_name AS name, variant_name AS variant, quantity FROM order_items WHERE order_id = $1 ORDER BY id",
          [itemOrder],
        );
    ctx.items = items;
  }
  if (row.request_id) {
    const { rows } = await pool.query(
      "SELECT carrier, tracking_number, instructions FROM return_shipments WHERE request_id = $1 AND status <> 'CANCELLED' LIMIT 1",
      [row.request_id],
    );
    if (rows[0] && ["RETURN_PICKUP_ARRANGED", "RETURN_IN_TRANSIT"].includes(row.template_key)) {
      ctx.carrier_label = CARRIER_LABELS[rows[0].carrier] || rows[0].carrier;
      ctx.tracking_number = rows[0].tracking_number || undefined;
      ctx.instructions = rows[0].instructions || undefined;
    }
  }
  if (row.refund_id) {
    const { rows } = await pool.query(
      "SELECT amount_paise, razorpay_refund_id FROM return_refunds WHERE id = $1",
      [row.refund_id],
    );
    if (rows[0]) {
      ctx.amount = paise(rows[0].amount_paise);
      ctx.refund_reference = rows[0].razorpay_refund_id || undefined;
    }
  }
  return ctx;
}

function redact(message) {
  let text = String(message || "Unknown error");
  for (const secret of [env.resendApiKey]) {
    if (secret && secret.length > 3) text = text.split(secret).join("[redacted]");
  }
  text = text.replace(/\bre_[A-Za-z0-9_]{8,}/g, "[redacted]");
  return text.replace(/\s+/g, " ").slice(0, 300);
}

async function sendOne(row) {
  if (!row.recipient_email) {
    await pool.query("UPDATE email_notifications SET status='SKIPPED', skip_reason='NO_RECIPIENT', locked_until=NULL, updated_at=NOW() WHERE id=$1", [row.id]);
    return "SKIPPED";
  }
  let rendered;
  try {
    rendered = templates.render(row.template_key, await loadContext(row));
  } catch (error) {
    await pool.query(
      "UPDATE email_notifications SET status='FAILED', skip_reason='RENDER_ERROR', attempts=$2, last_error=$3, locked_until=NULL, updated_at=NOW() WHERE id=$1",
      [row.id, MAX_ATTEMPTS, redact(error.message)],
    );
    return "FAILED";
  }
  // Final check immediately before sending, against the database clock: a row
  // claimed just before its deadline (or retried after a long outage) is
  // expired here instead of being sent late.
  if (await expireStale(row.id)) return "EXPIRED";
  try {
    // The row id is the Resend idempotency key: if an attempt times out after
    // Resend already accepted the message, the retry returns the original result
    // instead of sending a second email (Resend keeps keys for 24 hours, longer
    // than the whole backoff schedule).
    const result = await transport.send({
      to: row.recipient_email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: `sgs-notification-${row.id}`,
    });
    await pool.query(
      `UPDATE email_notifications SET status='ACCEPTED', subject=$2, provider=$3, provider_message_id=$4,
              sent_at=NOW(), last_error=NULL, locked_until=NULL, updated_at=NOW() WHERE id=$1`,
      [row.id, rendered.subject, result.provider || null, result.messageId ? String(result.messageId).slice(0, 200) : null],
    );
    return "ACCEPTED";
  } catch (error) {
    const lastError = redact(`${error.code || error.name}: ${error.message}`);
    const kind = error.kind || "TRANSIENT";
    if (kind === "PERMANENT" || kind === "DUPLICATE_RISK") {
      // Retrying cannot help (rejected message) or could send a duplicate.
      await pool.query(
        `UPDATE email_notifications SET status='FAILED', subject=$2, last_error=$3, attempts=$4,
                skip_reason=$5, locked_until=NULL, updated_at=NOW() WHERE id=$1`,
        [row.id, rendered.subject, lastError, MAX_ATTEMPTS, kind === "PERMANENT" ? "PROVIDER_REJECTED" : "DUPLICATE_RISK"],
      );
      return "FAILED";
    }
    if (kind === "BLOCKED") {
      // Credentials, sender domain, quota or rate limit: the message is fine and
      // the attempt is not counted, so notifications wait until it is fixed.
      const delaySeconds = Math.min(
        Math.max(error.retryAfterSeconds || BLOCKED_RETRY_SECONDS[error.code] || 1800, 60),
        6 * 3600,
      );
      await pool.query(
        `UPDATE email_notifications SET status='FAILED', subject=$2, last_error=$3, attempts=$4, locked_until=NULL,
                next_attempt_at = NOW() + ($5 || ' seconds')::interval, updated_at=NOW() WHERE id=$1`,
        [row.id, rendered.subject, lastError, Math.max(row.attempts - 1, 0), String(delaySeconds)],
      );
      return "FAILED";
    }
    const attempts = row.attempts; // already incremented when claimed
    const delaySeconds = Math.min(60 * 2 ** (attempts - 1), 6 * 3600);
    await pool.query(
      `UPDATE email_notifications SET status='FAILED', subject=$2, last_error=$3, locked_until=NULL,
              next_attempt_at = NOW() + ($4 || ' seconds')::interval, updated_at=NOW() WHERE id=$1`,
      [row.id, rendered.subject, lastError, String(delaySeconds)],
    );
    return "FAILED";
  }
}

// Marks one claimed row EXPIRED if it is past its template's deadline. The
// UPDATE only matches a row still PROCESSING, so it can never touch a row another
// worker finished.
async function expireStale(id) {
  const { rows } = await pool.query(
    `UPDATE email_notifications n
        SET status='EXPIRED', skip_reason='EXPIRED_TIME_SENSITIVE', locked_until=NULL, updated_at=NOW(),
            last_error = LEFT(
              CASE WHEN n.last_error IS NULL THEN rule.reason
                   ELSE rule.reason || ' Last provider error: ' || n.last_error END, 300)
       FROM (SELECT key, max_age, 'Not sent: this ' || label || ' notice expired after ' ||
                    (max_age / 3600) || ' hours in the queue.' AS reason
               FROM unnest($2::text[], $3::int[], $4::text[]) AS r(key, max_age, label)) AS rule
      WHERE n.id = $1 AND n.status = 'PROCESSING' AND rule.key = n.template_key
        AND n.created_at + rule.max_age * INTERVAL '1 second' <= NOW()
      RETURNING n.id`,
    [id, EXPIRY_KEYS, EXPIRY_SECONDS, EXPIRY_KEYS.map((key) => EXPIRY_RULES[key].label)],
  );
  return rows.length > 0;
}

// Expires queued rows already past their deadline, in one atomic statement. It
// only touches rows nobody is processing (PENDING/FAILED, or PROCESSING with a
// lapsed lock), so it cannot race a worker that is mid-send; that worker runs
// the final check in sendOne. Runs even when Resend is not configured, so
// history is accurate and an outage never turns into late emails.
async function expireStaleQueued({ orderIds = null } = {}) {
  const { rowCount } = await pool.query(
    `UPDATE email_notifications n
        SET status='EXPIRED', skip_reason='EXPIRED_TIME_SENSITIVE', locked_until=NULL, updated_at=NOW(),
            last_error = LEFT(
              CASE WHEN n.last_error IS NULL THEN rule.reason
                   ELSE rule.reason || ' Last provider error: ' || n.last_error END, 300)
       FROM (SELECT key, max_age, 'Not sent: this ' || label || ' notice expired after ' ||
                    (max_age / 3600) || ' hours in the queue.' AS reason
               FROM unnest($1::text[], $2::int[], $3::text[]) AS r(key, max_age, label)) AS rule
      WHERE rule.key = n.template_key
        AND n.created_at + rule.max_age * INTERVAL '1 second' <= NOW()
        AND ($4::uuid[] IS NULL OR n.order_id = ANY($4::uuid[]))
        AND (n.status IN ('PENDING','FAILED') OR (n.status = 'PROCESSING' AND n.locked_until < NOW()))`,
    [EXPIRY_KEYS, EXPIRY_SECONDS, EXPIRY_KEYS.map((key) => EXPIRY_RULES[key].label), orderIds],
  );
  return rowCount;
}

// `orderIds` (tests) limits the run to those orders so parallel test processes
// sharing one database never send each other's queued rows.
async function processDue({ limit = 20, orderIds = null } = {}) {
  const expired = await expireStaleQueued({ orderIds });
  // Without a configured provider rows stay queued (attempts are not burned);
  // they are sent as soon as Resend is configured, unless they have expired.
  if (!transport.status().configured) {
    return { processed: 0, accepted: 0, failed: 0, skipped: 0, expired };
  }
  const { rows } = await pool.query(
    `UPDATE email_notifications SET status='PROCESSING', attempts=attempts+1,
            locked_until = NOW() + INTERVAL '2 minutes', updated_at = NOW()
     WHERE id IN (
       SELECT n.id FROM email_notifications n
       WHERE ($3::uuid[] IS NULL OR n.order_id = ANY($3::uuid[]))
         AND ((n.status IN ('PENDING','FAILED') AND n.next_attempt_at <= NOW() AND n.attempts < $2
              AND COALESCE(n.skip_reason,'') <> 'RENDER_ERROR')
          OR (n.status = 'PROCESSING' AND n.locked_until < NOW() AND n.attempts < $2))
         AND NOT ${expiredCondition("n", "$4", "$5")}
       ORDER BY n.created_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) RETURNING *`,
    [limit, MAX_ATTEMPTS, orderIds, EXPIRY_KEYS, EXPIRY_SECONDS],
  );
  const results = { processed: rows.length, accepted: 0, failed: 0, skipped: 0, expired };
  for (const row of rows) {
    const outcome = await sendOne(row);
    if (outcome === "ACCEPTED") results.accepted += 1;
    else if (outcome === "FAILED") results.failed += 1;
    else if (outcome === "EXPIRED") results.expired += 1;
    else results.skipped += 1;
  }
  return results;
}

module.exports = {
  MAX_ATTEMPTS,
  enqueue,
  onOrderStatus,
  onTrackingException,
  onPaymentFailed,
  onReturnEvent,
  classifyCourierException,
  EXPIRY_RULES,
  processDue,
  kick,
  setAutoProcessForTests,
};
