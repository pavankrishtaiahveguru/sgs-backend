// Central email notification service (transactional outbox).
//
// Business code calls the on*() hooks INSIDE the transaction that persists the
// business change. A hook only inserts an idempotent outbox row, guarded by a
// savepoint so a notification problem can never roll back the business
// operation. A separate dispatcher sends queued rows after commit, so email
// failures never affect orders, shipments, refunds or returns.
const { randomUUID } = require("node:crypto");
const pool = require("../config/database");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const transport = require("./emailTransport");
const templates = require("./emailTemplates");

const MAX_ATTEMPTS = 5;
const STAGE_RANK = { ORDER_PLACED: 0, CONFIRMED: 1, PROCESSING: 2, SHIPPED: 3, OUT_FOR_DELIVERY: 4, DELIVERED: 5 };
const CARRIER_LABELS = { DELHIVERY: "Delhivery Surface", DTDC: "DTDC Standard", RAPIDO: "Rapido (local delivery)" };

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
function kick() {
  if (kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    processDue().catch(() => {});
  }, 750);
  kickTimer.unref?.();
}

async function templateEnabled(key, client = pool) {
  const { rows } = await client.query("SELECT enabled FROM email_templates WHERE template_key = $1", [key]);
  return rows[0] ? rows[0].enabled : true;
}

async function customerEmailForOrder(orderId, client) {
  const { rows } = await client.query(
    `SELECT u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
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
  if (!skip && !(await templateEnabled(template, client))) skip = "TEMPLATE_DISABLED";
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
    const { rows } = await client.query("SELECT order_id FROM return_requests WHERE id = $1", [event.requestId]);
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
    const context = template === "REQUEST_APPROVED" && event.customerVisible !== false && event.note ? { note: event.note } : {};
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
  for (const secret of [env.smtpPassword, env.smtpUser]) {
    if (secret && secret.length > 3) text = text.split(secret).join("[redacted]");
  }
  return text.replace(/\s+/g, " ").slice(0, 300);
}

async function overridesFor(key) {
  const { rows } = await pool.query("SELECT enabled, subject, intro FROM email_templates WHERE template_key = $1", [key]);
  return rows[0] || { enabled: true, subject: null, intro: null };
}

async function sendOne(row) {
  const override = await overridesFor(row.template_key);
  if (!override.enabled) {
    await pool.query("UPDATE email_notifications SET status='SKIPPED', skip_reason='TEMPLATE_DISABLED', locked_until=NULL, updated_at=NOW() WHERE id=$1", [row.id]);
    return "SKIPPED";
  }
  if (!row.recipient_email) {
    await pool.query("UPDATE email_notifications SET status='SKIPPED', skip_reason='NO_RECIPIENT', locked_until=NULL, updated_at=NOW() WHERE id=$1", [row.id]);
    return "SKIPPED";
  }
  let rendered;
  try {
    rendered = templates.render(row.template_key, await loadContext(row), { subject: override.subject, intro: override.intro });
  } catch (error) {
    await pool.query(
      "UPDATE email_notifications SET status='FAILED', skip_reason='RENDER_ERROR', attempts=$2, last_error=$3, locked_until=NULL, updated_at=NOW() WHERE id=$1",
      [row.id, MAX_ATTEMPTS, redact(error.message)],
    );
    return "FAILED";
  }
  try {
    const result = await Promise.race([
      transport.send({ to: row.recipient_email, subject: rendered.subject, html: rendered.html, text: rendered.text }),
      new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("Email provider timed out."), { code: "ETIMEDOUT" })), 30_000).unref?.()),
    ]);
    await pool.query(
      `UPDATE email_notifications SET status='ACCEPTED', subject=$2, provider=$3, provider_message_id=$4,
              sent_at=NOW(), last_error=NULL, locked_until=NULL, updated_at=NOW() WHERE id=$1`,
      [row.id, rendered.subject, result.provider || null, result.messageId ? String(result.messageId).slice(0, 200) : null],
    );
    return "ACCEPTED";
  } catch (error) {
    const attempts = row.attempts; // already incremented when claimed
    const delaySeconds = Math.min(60 * 2 ** (attempts - 1), 6 * 3600);
    await pool.query(
      `UPDATE email_notifications SET status='FAILED', subject=$2, last_error=$3, locked_until=NULL,
              next_attempt_at = NOW() + ($4 || ' seconds')::interval, updated_at=NOW() WHERE id=$1`,
      [row.id, rendered.subject, redact(`${error.code || error.name}: ${error.message}`), String(delaySeconds)],
    );
    return "FAILED";
  }
}

// `orderIds` (tests) limits the run to those orders so parallel test processes
// sharing one database never send each other's queued rows.
async function processDue({ limit = 20, orderIds = null } = {}) {
  // Without a configured provider rows stay queued (attempts are not burned);
  // the admin page shows the provider as not configured.
  if (!transport.status().configured) {
    return { processed: 0, accepted: 0, failed: 0, skipped: 0 };
  }
  const { rows } = await pool.query(
    `UPDATE email_notifications SET status='PROCESSING', attempts=attempts+1,
            locked_until = NOW() + INTERVAL '2 minutes', updated_at = NOW()
     WHERE id IN (
       SELECT id FROM email_notifications
       WHERE ($3::uuid[] IS NULL OR order_id = ANY($3::uuid[]))
         AND ((status IN ('PENDING','FAILED') AND next_attempt_at <= NOW() AND attempts < $2
              AND COALESCE(skip_reason,'') <> 'RENDER_ERROR')
          OR (status = 'PROCESSING' AND locked_until < NOW() AND attempts < $2))
       ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) RETURNING *`,
    [limit, MAX_ATTEMPTS, orderIds],
  );
  const results = { processed: rows.length, accepted: 0, failed: 0, skipped: 0 };
  for (const row of rows) {
    const outcome = await sendOne(row);
    if (outcome === "ACCEPTED") results.accepted += 1;
    else if (outcome === "FAILED") results.failed += 1;
    else results.skipped += 1;
  }
  return results;
}

/* ---------------------------------- admin ---------------------------------- */

async function listTemplates() {
  const { rows } = await pool.query("SELECT template_key, enabled, subject, intro, updated_at FROM email_templates");
  const byKey = new Map(rows.map((r) => [r.template_key, r]));
  return Object.entries(templates.TEMPLATES).map(([key, def]) => {
    const row = byKey.get(key);
    return {
      key,
      label: def.label,
      group: def.group,
      audience: def.admin ? "ADMIN" : "CUSTOMER",
      enabled: row ? row.enabled : true,
      default_subject: def.subject,
      default_intro: def.intro,
      subject: row?.subject || null,
      intro: row?.intro || null,
      updated_at: row?.updated_at || null,
    };
  });
}

async function updateTemplate(key, { enabled, subject, intro }, adminId) {
  if (!templates.TEMPLATES[key]) throw new AppError("Unknown template.", 404);
  const clean = (value, max, label) => {
    if (value === null || value === undefined || value === "") return null;
    const problem = templates.validateCopy(value.trim(), { max });
    if (problem) throw new AppError(`${label}: ${problem}`, 400);
    return value.trim();
  };
  const nextSubject = clean(subject, 200, "Subject");
  const nextIntro = clean(intro, 1000, "Message");
  await pool.query(
    `INSERT INTO email_templates (template_key, enabled, subject, intro, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,NOW())
     ON CONFLICT (template_key) DO UPDATE SET enabled=$2, subject=$3, intro=$4, updated_by=$5, updated_at=NOW()`,
    [key, enabled !== false, nextSubject, nextIntro, adminId],
  );
  return (await listTemplates()).find((t) => t.key === key);
}

async function preview(key, draft = {}) {
  if (!templates.TEMPLATES[key]) throw new AppError("Unknown template.", 404);
  const saved = await overridesFor(key);
  const pick = (value, fallback, max, label) => {
    const text = value === undefined ? fallback : value;
    if (!text) return null;
    const problem = templates.validateCopy(text, { max });
    if (problem) throw new AppError(`${label}: ${problem}`, 400);
    return text;
  };
  return templates.render(key, templates.SAMPLE_CONTEXT, {
    subject: pick(draft.subject, saved.subject, 200, "Subject"),
    intro: pick(draft.intro, saved.intro, 1000, "Message"),
  });
}

async function sendTest(key, to, adminId, draft = {}) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to || "")) || to.length > 254) {
    throw new AppError("Enter a valid test email address.", 400);
  }
  if (!transport.status().configured) throw new AppError("Email delivery is not configured (SMTP settings missing).", 409);
  const rendered = await preview(key, draft);
  const id = randomUUID();
  await pool.query(
    `INSERT INTO email_notifications (idempotency_key, template_key, recipient_type, recipient_email, subject, status, attempts)
     VALUES ($1,$2,'TEST',$3,$4,'PROCESSING',1)`,
    [`test:${id}`, key, to, rendered.subject],
  );
  try {
    const result = await transport.send({ to, subject: `[TEST] ${rendered.subject}`, html: rendered.html, text: rendered.text });
    await pool.query(
      "UPDATE email_notifications SET status='ACCEPTED', provider=$2, provider_message_id=$3, sent_at=NOW(), updated_at=NOW() WHERE idempotency_key=$1",
      [`test:${id}`, result.provider || null, result.messageId || null],
    );
    return { status: "ACCEPTED", provider: result.provider, note: "Accepted by the email provider. Delivery to the inbox is not confirmed." };
  } catch (error) {
    await pool.query("UPDATE email_notifications SET status='FAILED', last_error=$2, updated_at=NOW() WHERE idempotency_key=$1", [`test:${id}`, redact(`${error.code || error.name}: ${error.message}`)]);
    throw new AppError("The test email could not be sent. Check the email provider configuration.", 502);
  }
}

async function listNotifications({ status, template, search, page = 1, limit = 25 }) {
  const params = [];
  const where = [];
  if (status) { params.push(status); where.push(`n.status = $${params.length}`); }
  if (template) { params.push(template); where.push(`n.template_key = $${params.length}`); }
  if (search) {
    params.push(`%${search}%`);
    where.push(`(o.order_number ILIKE $${params.length} OR r.reference ILIKE $${params.length} OR n.recipient_email ILIKE $${params.length})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT n.id, n.template_key, n.recipient_type, n.recipient_email, n.subject, n.status, n.skip_reason,
            n.attempts, n.last_error, n.provider, n.provider_message_id, n.created_at, n.sent_at, n.next_attempt_at,
            o.order_number, r.reference AS request_reference, n.refund_id
     FROM email_notifications n
     LEFT JOIN orders o ON o.id = n.order_id
     LEFT JOIN return_requests r ON r.id = n.request_id
     ${whereSql} ORDER BY n.created_at DESC LIMIT ${Number(limit)} OFFSET ${(Number(page) - 1) * Number(limit)}`,
    params,
  );
  const { rows: counts } = await pool.query("SELECT status, COUNT(*)::INTEGER AS n FROM email_notifications GROUP BY status");
  return { notifications: rows, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])), provider: transport.status() };
}

async function retry(id) {
  const { rows } = await pool.query(
    `UPDATE email_notifications SET status='PENDING', attempts=0, next_attempt_at=NOW(), last_error=NULL,
            skip_reason=NULL, updated_at=NOW()
     WHERE id=$1 AND recipient_type <> 'TEST' AND (status='FAILED' OR (status='SKIPPED' AND skip_reason = 'TEMPLATE_DISABLED'))
     RETURNING id`,
    [id],
  );
  if (!rows[0]) throw new AppError("Only failed or disabled notifications can be retried.", 409);
  kick();
  return { id: rows[0].id, status: "PENDING" };
}

module.exports = {
  MAX_ATTEMPTS,
  enqueue,
  onOrderStatus,
  onTrackingException,
  onPaymentFailed,
  onReturnEvent,
  classifyCourierException,
  processDue,
  kick,
  listTemplates,
  updateTemplate,
  preview,
  sendTest,
  listNotifications,
  retry,
};
