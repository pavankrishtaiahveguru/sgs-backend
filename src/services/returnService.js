const jwt = require("jsonwebtoken");
const pool = require("../config/database");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const repo = require("../repositories/returnRepository");
const razorpayConfig = require("../config/razorpay");
const rules = require("./returnRules");

const REASONS = [
  "DAMAGED",
  "DEFECTIVE",
  "WRONG_ITEM",
  "NOT_AS_DESCRIBED",
  "SIZE_OR_FIT",
  "CHANGED_MIND",
  "OTHER",
];

// Admin-driven state machine. Customers can never trigger any of these.
const TRANSITIONS = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["RETURN_PICKUP_PENDING", "RETURN_RECEIVED"],
  RETURN_PICKUP_PENDING: ["RETURN_IN_TRANSIT", "RETURN_RECEIVED", "RETURN_PICKUP_FAILED"],
  RETURN_PICKUP_FAILED: ["RETURN_PICKUP_PENDING", "RETURN_RECEIVED", "CLOSED"],
  RETURN_IN_TRANSIT: ["RETURN_RECEIVED", "RETURN_PICKUP_FAILED"],
  RETURN_RECEIVED: ["INSPECTION_PENDING"],
  INSPECTION_PENDING: ["INSPECTION_APPROVED", "INSPECTION_REJECTED"],
  INSPECTION_APPROVED: ["REFUND_PENDING", "EXCHANGE_REPLACEMENT_PENDING"],
  INSPECTION_REJECTED: ["CLOSED"],
  REFUND_PENDING: ["REFUND_PROCESSING", "CLOSED"],
  REFUND_PROCESSING: ["REFUNDED", "REFUND_PENDING"],
  REFUNDED: ["CLOSED"],
  EXCHANGE_REPLACEMENT_PENDING: ["REPLACEMENT_PROCESSING"],
  REPLACEMENT_PROCESSING: ["REPLACEMENT_SHIPPED", "REPLACEMENT_DISPATCH_FAILED", "EXCHANGE_COMPLETED"],
  REPLACEMENT_SHIPPED: ["EXCHANGE_COMPLETED", "REPLACEMENT_DISPATCH_FAILED"],
  REPLACEMENT_DISPATCH_FAILED: ["REPLACEMENT_PROCESSING", "REPLACEMENT_SHIPPED", "EXCHANGE_COMPLETED"],
  EXCHANGE_COMPLETED: ["CLOSED"],
  REJECTED: ["CLOSED"],
  CLOSED: [],
};

let gatewayOverride = null;
function setGateway(gateway) {
  gatewayOverride = gateway;
}
function gateway() {
  if (gatewayOverride) return gatewayOverride;
  if (!razorpayConfig.isConfigured) {
    throw new AppError("Razorpay is not configured; refunds are unavailable.", 503);
  }
  return razorpayConfig.razorpay;
}

function notFoundLookup() {
  return new AppError("We couldn't find an order matching those details.", 404);
}

function normalizeOrderNumber(value) {
  const text = String(value || "").trim().toUpperCase().replace(/\s+/g, "");
  if (/^\d{4,12}$/.test(text)) return `SGS-${text}`;
  if (/^SGS-?\d{4,12}$/.test(text)) return text.replace(/^SGS-?/, "SGS-");
  return null;
}

function normalizePhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

function parseContact(value) {
  const text = String(value || "").trim();
  if (text.includes("@")) {
    if (text.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return null;
    return { kind: "email", value: text.toLowerCase() };
  }
  const phone = normalizePhone(text);
  return phone ? { kind: "phone", value: phone } : null;
}

function signToken(orderId) {
  if (!env.jwtSecret) throw new AppError("Return requests are not configured.", 503);
  return jwt.sign({ type: "return_lookup", oid: orderId }, env.jwtSecret, {
    expiresIn: "30m",
  });
}

function orderIdFromToken(token) {
  try {
    const payload = jwt.verify(String(token || ""), env.jwtSecret);
    if (payload.type !== "return_lookup" || !payload.oid) throw new Error("type");
    return payload.oid;
  } catch {
    throw new AppError("Your session expired. Please look up your order again.", 401);
  }
}

function policyView(policy) {
  if (!policy) return null;
  return {
    version: policy.version,
    policy_text: policy.policy_text,
    return_window_days: policy.return_window_days,
    exchange_window_days: policy.exchange_window_days,
    refund_includes_shipping: policy.refund_includes_shipping,
    reverse_shipping_payer: policy.reverse_shipping_payer,
    excluded_notes: policy.excluded_notes,
    published_at: policy.published_at,
  };
}

// Eligibility uses the DATABASE clock (order.db_now) and the recorded delivery
// timestamp, never the browser or application-server time.
function eligibility(order, policy) {
  if (!policy) {
    return { eligible: false, reason: "POLICY_NOT_PUBLISHED", message: "Returns and exchanges are not open yet. Please contact support." };
  }
  if (!["PAID", "PARTIALLY_REFUNDED"].includes(order.payment_status)) {
    return { eligible: false, reason: "NOT_PAID", message: "Only paid orders can be returned or exchanged." };
  }
  if (order.shipping_status !== "DELIVERED") {
    return { eligible: false, reason: "NOT_DELIVERED", message: "Return or exchange can be requested after your order is delivered." };
  }
  const now = order.db_now ? new Date(order.db_now) : new Date();
  const deliveredAt = order.delivered_at ? new Date(order.delivered_at) : null;
  const windows = {
    RETURN: policy.return_window_days,
    EXCHANGE: policy.exchange_window_days,
  };
  const open = {};
  const deadlines = {};
  for (const type of ["RETURN", "EXCHANGE"]) {
    deadlines[type] = deliveredAt && windows[type] ? rules.addHours(deliveredAt, windows[type] * 24) : null;
    open[type] = !windows[type] || !deliveredAt || now.getTime() <= deadlines[type].getTime();
  }
  // Wrong/damaged claims need a recorded delivery time: the 48 hours run from it.
  const claimDeadline = deliveredAt ? rules.addHours(deliveredAt, rules.WRONG_DAMAGED_WINDOW_HOURS) : null;
  const claimOpen = Boolean(deliveredAt) && rules.withinWindow(deliveredAt, now, rules.WRONG_DAMAGED_WINDOW_HOURS);
  if (!open.RETURN && !open.EXCHANGE && !claimOpen) {
    return { eligible: false, reason: "WINDOW_CLOSED", message: "The request window for this order has closed." };
  }
  return {
    eligible: true,
    allowed_types: Object.keys(open).filter((t) => open[t]),
    claim: {
      open: claimOpen,
      deadline: claimDeadline,
      remaining_seconds: claimDeadline ? Math.max(0, Math.floor(rules.remainingMs(claimDeadline, now) / 1000)) : null,
      reason: !deliveredAt ? "NO_DELIVERY_TIMESTAMP" : claimOpen ? null : "WINDOW_EXPIRED",
    },
    return_deadline: deadlines.RETURN,
    exchange_deadline: deadlines.EXCHANGE,
    server_time: now,
  };
}

async function orderView(orderId) {
  const order = await repo.getOrderSummary(orderId);
  if (!order) throw notFoundLookup();
  const policy = await repo.getPublishedPolicy();
  const items = await repo.getItemsWithEligibility(orderId);
  return {
    order: {
      order_number: order.order_number,
      created_at: order.created_at,
      shipping_status: order.shipping_status,
      delivered_at: order.delivered_at,
    },
    items: items.map((item) => ({
      order_item_id: item.order_item_id,
      product_name: item.product_name,
      variant_name: item.variant_name,
      image_url: item.image_url,
      quantity: item.quantity,
      unit_price: item.unit_price,
      eligible_quantity: item.eligible_quantity,
      replacement_in_stock: item.replacement_in_stock === true,
    })),
    eligibility: eligibility(order, policy),
    reasons: REASONS,
    policy: policyView(policy),
  };
}

async function verifyOrder({ orderNumber, contact }) {
  const normalizedNumber = normalizeOrderNumber(orderNumber);
  const parsedContact = parseContact(contact);
  if (!normalizedNumber || !parsedContact) {
    throw new AppError("Enter a valid order number and registered phone number or email.", 400);
  }
  const order = await repo.findOrderForLookup(normalizedNumber);
  let matches = false;
  if (order) {
    if (parsedContact.kind === "email") {
      matches = Boolean(order.user_email) && order.user_email.toLowerCase() === parsedContact.value;
    } else {
      const stored = normalizePhone(order.user_mobile || order.guest_mobile);
      matches = Boolean(stored) && stored === parsedContact.value;
    }
  }
  // Same response whether the order is missing or belongs to someone else.
  if (!matches) throw notFoundLookup();
  return order;
}

async function lookupOrder(input) {
  const order = await verifyOrder(input);
  return { token: signToken(order.id), ...(await orderView(order.id)) };
}

// Simplified customer form: ownership is verified server-side from the order
// number + registered phone/email; all items still eligible are attached so the
// admin workflow (refund amount, inspection, replacement) keeps working.
async function submitSimpleRequest({ orderNumber, contact, type }) {
  if (!["RETURN", "EXCHANGE"].includes(type)) {
    throw new AppError("Select Return or Exchange.", 400);
  }
  const order = await verifyOrder({ orderNumber, contact });
  return submitRequest(signToken(order.id), {
    type,
    reason_code: "UNSPECIFIED",
    comments: "",
    simple: true,
  });
}

async function getOrderByToken(token) {
  return orderView(orderIdFromToken(token));
}

const rupees = (paise) => (paise === null || paise === undefined ? null : Number(paise) / 100);

// Customer-safe refund breakdown. Admin-only reasoning (policy internals,
// missing-rule diagnostics, admin ids) is never included.
function customerRefundBreakdown(row) {
  const calc = row.refund_calculation;
  if (!calc || row.request_type !== "RETURN") return null;
  if (["REQUESTED", "REJECTED"].includes(row.status)) return null;
  const computed = calc.status === "COMPUTED";
  const storePays = calc.transport_payer === "STORE";
  return {
    calculated: computed,
    original_item_amount: rupees(calc.original_item_paise),
    allocated_discount: rupees(calc.allocated_discount_paise),
    refundable_item_amount: rupees(calc.refundable_item_paise),
    transport_paid_by: calc.transport_payer === "STORE" ? "SGS" : calc.transport_payer === "CUSTOMER" ? "CUSTOMER" : null,
    // For approved wrong/damaged claims this is the transport SGS paid (when recorded).
    sgs_transport_amount: storePays ? rupees(calc.recorded_transport_charge_paise) : null,
    customer_transport_deduction: computed ? rupees(calc.customer_transport_deduction_paise) : null,
    final_refund_amount: computed ? rupees(calc.final_refund_paise) : null,
    note: computed ? null : "Your final refund amount will be confirmed by our team.",
  };
}

function refundStage(row, refunds) {
  if (row.request_type !== "RETURN") return null;
  const latest = refunds[refunds.length - 1];
  if (latest) {
    if (latest.status === "PROCESSED") return "COMPLETED";
    if (latest.status === "FAILED") return "FAILED";
    return "PROCESSING";
  }
  return row.status === "REFUND_PENDING" ? "APPROVED" : null;
}

function customerRequestView(row, events, refunds) {
  const now = row.db_now || new Date();
  return {
    id: row.id,
    reference: row.reference,
    type: row.request_type,
    category: row.request_category,
    issue_type: row.issue_type,
    status: row.status,
    approval_state: rules.approvalState(row, now),
    order_number: row.order_number,
    reason_code: row.reason_code,
    comments: row.comments,
    rejection_reason: row.rejection_reason,
    customer_message: row.customer_message,
    requested_at: row.requested_at,
    customer_submission_deadline: row.customer_submission_deadline,
    admin_approval_deadline: row.admin_approval_deadline,
    decision_at: row.admin_decision_at,
    // What the customer is told: the rejection reason, else the store's message.
    decision_message: row.rejection_reason || row.customer_message || null,
    updated_at: row.updated_at,
    server_time: now,
    items: row.items,
    return_shipment: row.return_shipment
      ? {
          carrier: row.return_shipment.carrier,
          tracking_number: row.return_shipment.tracking_number,
          status: row.return_shipment.status,
          instructions: row.return_shipment.instructions,
        }
      : null,
    refund: refunds.length
      ? {
          refunded_amount: Number(row.refunded_paise) / 100,
          status: row.latest_refund_status,
        }
      : null,
    refund_stage: refundStage(row, refunds),
    refund_breakdown: customerRefundBreakdown(row),
    replacement_order: row.replacement_order_number
      ? {
          order_number: row.replacement_order_number,
          shipping_status: row.replacement_shipping_status,
        }
      : null,
    history: events.map((event) => ({
      event_type: event.event_type,
      to_status: event.to_status,
      note: event.note,
      created_at: event.created_at,
    })),
  };
}

async function buildCustomerView(row) {
  const [events, refunds] = await Promise.all([
    repo.getEvents(row.id, true),
    repo.getRefunds(row.id),
  ]);
  return customerRequestView(row, events, refunds);
}

function categoryFor(payload) {
  if (payload.type === "EXCHANGE") return rules.CATEGORY.EXCHANGE;
  return payload.category === rules.CATEGORY.WRONG_DAMAGED
    ? rules.CATEGORY.WRONG_DAMAGED
    : rules.CATEGORY.CUSTOMER_RETURN;
}

async function submitRequest(token, payload) {
  const orderId = orderIdFromToken(token);
  const category = categoryFor(payload);
  const claim = category === rules.CATEGORY.WRONG_DAMAGED;
  if (payload.category === rules.CATEGORY.WRONG_DAMAGED && payload.type !== "RETURN") {
    throw new AppError("Wrong or damaged item claims are submitted as returns.", 400);
  }
  let reasonCode = payload.reason_code;
  if (claim) {
    if (!rules.ISSUE_TYPES[payload.issue_type]) throw new AppError("Select the type of issue.", 400);
    if (String(payload.comments || "").trim().length < 10) {
      throw new AppError("Please describe the issue (at least 10 characters).", 400);
    }
    reasonCode = rules.ISSUE_REASON_CODE[payload.issue_type];
  } else if (!payload.simple && !REASONS.includes(reasonCode)) {
    throw new AppError("Select a valid reason.", 400);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (!(await repo.lockOrderRow(orderId, client))) throw notFoundLookup();
    const order = await repo.getOrderSummary(orderId, client);
    const policy = await repo.getPublishedPolicy(client);
    const check = eligibility(order, policy);
    if (!check.eligible) throw new AppError(check.message, 409);
    if (claim) {
      // Customer submission deadline: 48 hours from the recorded delivery, judged by
      // the database clock. This never applies to an admin decision.
      if (check.claim.reason === "NO_DELIVERY_TIMESTAMP") {
        throw new AppError("We could not verify the delivery time of this order. Please contact support.", 409);
      }
      if (!check.claim.open) {
        throw new AppError(
          "The 48-hour window to report a wrong, damaged or defective item has ended for this order.",
          409,
        );
      }
    } else if (!check.allowed_types.includes(payload.type)) {
      throw new AppError("The request window for this option has closed.", 409);
    }
    const items = await repo.getItemsWithEligibility(orderId, client);
    let requestedItems = payload.items;
    if (payload.simple) {
      const { rows: active } = await client.query(
        `SELECT reference FROM return_requests
         WHERE order_id = $1 AND request_type = $2 AND status NOT IN ('REJECTED','CLOSED')
         LIMIT 1`,
        [orderId, payload.type],
      );
      if (active.length) {
        throw new AppError(
          `You already have an active ${payload.type === "RETURN" ? "return" : "exchange"} request for this order (${active[0].reference}).`,
          409,
        );
      }
      requestedItems = items
        .filter((item) => item.eligible_quantity > 0)
        .map((item) => ({ order_item_id: item.order_item_id, quantity: item.eligible_quantity }));
      if (!requestedItems.length) {
        throw new AppError("Every item on this order has already been requested.", 409);
      }
    }
    const byId = new Map(items.map((item) => [item.order_item_id, item]));
    const seen = new Set();
    const resolved = [];
    for (const requested of requestedItems) {
      const item = byId.get(requested.order_item_id);
      if (!item || seen.has(item.order_item_id)) {
        throw new AppError("One of the selected items is not part of this order.", 400);
      }
      seen.add(item.order_item_id);
      // Blocks double submits: a wrong/damaged claim stays "open" until rejected or
      // closed; for other kinds an identical (same item, same quantity) pending
      // request counts as a duplicate. Different partial quantities are allowed and
      // are still bounded by the database quantity guard.
      const { rows: duplicate } = await client.query(
        `SELECT r.reference FROM return_requests r
         JOIN return_request_items i ON i.request_id = r.id
         WHERE i.order_item_id = $1 AND r.request_category = $2
           AND (($4::int = i.quantity AND r.status = 'REQUESTED')
                OR ($3::boolean AND r.status NOT IN ('REJECTED','CLOSED')))
         LIMIT 1`,
        [item.order_item_id, category, claim, requested.quantity],
      );
      if (duplicate.length) {
        throw new AppError(
          `You already have an active request for "${item.product_name}" (${duplicate[0].reference}).`,
          409,
        );
      }
      if (requested.quantity > item.eligible_quantity) {
        throw new AppError(
          `Only ${item.eligible_quantity} unit(s) of "${item.product_name}" can still be requested.`,
          409,
        );
      }
      resolved.push({
        orderItemId: item.order_item_id,
        quantity: requested.quantity,
        unitPrice: item.unit_price,
      });
    }
    const submissionDeadline = claim
      ? check.claim.deadline
      : category === rules.CATEGORY.EXCHANGE
        ? check.exchange_deadline
        : check.return_deadline;
    const request = await repo.insertRequest(
      {
        type: payload.type,
        category,
        issueType: claim ? payload.issue_type : null,
        orderId,
        userId: order.user_id,
        reasonCode,
        comments: (payload.comments || "").trim(),
        policyId: policy.id,
        policySnapshot: policyView(policy),
        deliveredAt: order.delivered_at,
        customerSubmissionDeadline: submissionDeadline,
        // The 24-hour admin review SLA applies to customer-initiated returns only.
        adminApprovalHours: category === rules.CATEGORY.CUSTOMER_RETURN ? rules.ADMIN_APPROVAL_SLA_HOURS : null,
      },
      client,
    );
    for (const row of resolved) await repo.insertRequestItem(request.id, row, client);
    await repo.insertEvent(
      {
        requestId: request.id,
        eventType: "SUBMITTED",
        toStatus: "REQUESTED",
        actorType: "CUSTOMER",
        actorId: order.user_id,
        note: "Request submitted; pending approval.",
        metadata: { category },
      },
      client,
    );
    await client.query("COMMIT");
    return buildCustomerView(await repo.getById(request.id));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23514") {
      throw new AppError("That quantity has already been requested.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function listMine(userId) {
  const rows = await repo.listForUser(userId);
  return Promise.all(rows.map(buildCustomerView));
}

async function getMine(userId, requestId) {
  const row = await repo.getById(requestId);
  const mine = row && (await ownedBy(row, userId));
  if (!mine) throw new AppError("Request not found.", 404);
  return buildCustomerView(row);
}

async function ownedBy(row, userId) {
  const { rows } = await pool.query("SELECT 1 FROM return_requests WHERE id = $1 AND user_id = $2", [
    row.id,
    userId,
  ]);
  return rows.length > 0;
}

async function listByToken(token) {
  const orderId = orderIdFromToken(token);
  const { rows } = await pool.query(
    "SELECT id FROM return_requests WHERE order_id = $1 ORDER BY requested_at DESC",
    [orderId],
  );
  const views = [];
  for (const { id } of rows) views.push(await buildCustomerView(await repo.getById(id)));
  return views;
}

/* ---------------------------------- policy --------------------------------- */

async function getPublicPolicy() {
  return policyView(await repo.getPublishedPolicy());
}

async function getAdminPolicy() {
  const latest = await repo.getLatestPolicy();
  return { latest, published: await repo.getPublishedPolicy() };
}

async function savePolicy(data, adminId) {
  return repo.createPolicyVersion(data, adminId);
}

// Read-only history of every saved policy version.
async function getPolicyHistory() {
  return { versions: await repo.listPolicyVersions() };
}

async function getPolicyVersion(version) {
  const policy = await repo.getPolicyVersion(version);
  if (!policy) throw new AppError("Policy version not found.", 404);
  return { policy };
}

/* ----------------------------------- admin --------------------------------- */

function timing(row) {
  const now = row.db_now || new Date();
  const left = rules.remainingMs(row.admin_approval_deadline, now);
  const pending = row.status === "REQUESTED";
  return {
    approval_state: rules.approvalState(row, now),
    // Positive while inside the admin SLA, null once decided or when there is no SLA.
    approval_remaining_seconds: pending && left !== null && left >= 0 ? Math.floor(left / 1000) : null,
    approval_overdue_seconds: pending && left !== null && left < 0 ? Math.floor(-left / 1000) : null,
    customer_window_remaining_seconds:
      row.customer_submission_deadline
        ? Math.max(0, Math.floor(rules.remainingMs(row.customer_submission_deadline, now) / 1000))
        : null,
    server_time: now,
  };
}

async function adminList(filters) {
  const { rows, total } = await repo.listAdmin(filters);
  return {
    requests: rows.map((row) => ({
      id: row.id,
      reference: row.reference,
      type: row.request_type,
      category: row.request_category,
      issue_type: row.issue_type,
      status: row.status,
      order_number: row.order_number,
      customer_name: row.customer_name,
      customer_phone: row.customer_phone,
      customer_email: row.customer_email,
      products: row.items.map((item) => `${item.product_name} × ${item.quantity}`),
      requested_at: row.requested_at,
      customer_submission_deadline: row.customer_submission_deadline,
      admin_approval_deadline: row.admin_approval_deadline,
      admin_decision_at: row.admin_decision_at,
      admin_decision_reason: row.admin_decision_reason,
      courier: row.return_shipment?.carrier || null,
      ...timing(row),
    })),
    total,
    page: filters.page,
    limit: filters.limit,
  };
}

async function adminStats(type, category) {
  return repo.counts(type, category);
}

async function adminDetail(requestId) {
  const row = await repo.getById(requestId);
  if (!row) throw new AppError("Request not found.", 404);
  const [events, refunds, notifications, chargeHistory] = await Promise.all([
    repo.getEvents(requestId, false),
    repo.getRefunds(requestId),
    repo.getNotifications(requestId),
    repo.getChargeHistory(requestId),
  ]);
  const { rows: inspection } = await pool.query(
    "SELECT outcome, notes, inspected_at FROM return_inspections WHERE request_id = $1",
    [requestId],
  );
  return {
    ...row,
    ...timing(row),
    refunded_paise: Number(row.refunded_paise),
    transport_charge_paise: row.transport_charge_paise === null ? null : Number(row.transport_charge_paise),
    inspection: inspection[0] || null,
    refunds,
    refund_stage: refundStage(row, refunds),
    transport_charge_history: chargeHistory,
    transport_charge_correctable:
      row.request_type === "RETURN" &&
      rules.payerFor(row.request_category || rules.CATEGORY.CUSTOMER_RETURN) === "CUSTOMER" &&
      row.transport_charge_paise !== null &&
      TRANSPORT_EDITABLE.includes(row.status) &&
      refunds.length === 0,
    history: events,
    // Email delivery state, including "no verified email" skips.
    notifications,
    email_unavailable: notifications.some((n) => n.skip_reason === "NO_RECIPIENT" && n.recipient_type === "CUSTOMER"),
    allowed_next: TRANSITIONS[row.status] || [],
  };
}

async function withRequest(requestId, work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const request = await repo.lockRequest(requestId, client);
    if (!request) throw new AppError("Request not found.", 404);
    const result = await work(client, request);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function move(client, request, to, admin, eventType, note, extra = {}) {
  if (!(TRANSITIONS[request.status] || []).includes(to)) {
    throw new AppError(`Cannot move a request from ${request.status} to ${to}.`, 409);
  }
  await repo.setStatus(request.id, to, extra, client);
  await repo.insertEvent(
    {
      requestId: request.id,
      eventType,
      fromStatus: request.status,
      toStatus: to,
      actorType: admin ? "ADMIN" : "SYSTEM",
      actorId: admin?.id,
      note,
      customerVisible: extra.customerVisible !== false,
      metadata: extra.metadata,
    },
    client,
  );
  return { ...request, status: to };
}

// Computes (and stores) the refund snapshot from persisted order data. Called
// inside the request's own transaction with the request row already locked.
async function calculateRefund(client, request) {
  const order = await repo.getOrderSummary(request.order_id, client);
  const [orderLines, requestItems] = await Promise.all([
    repo.getOrderLines(request.order_id, client),
    repo.getRequestItemsWithPrior(request, client),
  ]);
  const calculation = rules.computeRefund({
    orderLines,
    requestItems,
    orderDiscountPaise: Math.round(Number(order.discount || 0) * 100),
    category: request.request_category || rules.CATEGORY.CUSTOMER_RETURN,
    recordedTransportPaise: request.transport_charge_paise === null || request.transport_charge_paise === undefined
      ? null
      : Number(request.transport_charge_paise),
  });
  calculation.calculated_at = order.db_now;
  // For audit only: what the (never modified) policy snapshot said. It does not
  // influence the calculation.
  calculation.policy_snapshot_payer = request.policy_snapshot?.reverse_shipping_payer || null;
  await repo.saveRefundCalculation(request.id, calculation, calculation.transport_payer, client);
  return calculation;
}

// Admin decisions are NEVER limited by the customer's submission window or by the
// 24-hour admin SLA: the only requirement is that the request is still undecided.
// The request row is locked by withRequest, so two concurrent decisions serialize
// and the loser fails the state-machine check.
async function approve(requestId, admin, note) {
  await withRequest(requestId, async (client, request) => {
    if (request.request_type === "RETURN" && request.status === "REQUESTED") {
      // Stored before the status event so the approval email carries the breakdown.
      await calculateRefund(client, request);
    }
    return move(client, request, "APPROVED", admin, "APPROVED", note, {
      customerMessage: note,
      decision: true,
      decisionReason: note || null,
      decisionBy: admin?.id,
    });
  });
  return adminDetail(requestId);
}

async function reject(requestId, admin, reason) {
  if (!reason || !reason.trim()) throw new AppError("A rejection reason is required.", 400);
  await withRequest(requestId, (client, request) =>
    move(client, request, "REJECTED", admin, "REJECTED", reason.trim(), {
      rejectionReason: reason.trim(),
      decision: true,
      decisionReason: reason.trim(),
      decisionBy: admin?.id,
    }),
  );
  return adminDetail(requestId);
}

const TRANSPORT_EDITABLE = [
  "APPROVED", "RETURN_PICKUP_PENDING", "RETURN_PICKUP_FAILED", "RETURN_IN_TRANSIT",
  "RETURN_RECEIVED", "INSPECTION_PENDING", "INSPECTION_APPROVED", "REFUND_PENDING",
];

// Records the actual return transport charge (from the courier's own bill) so the
// refund can be calculated. It is recorded ONCE per request, with the admin, time
// and (for a customer-paid return) a reason when the amount is zero, so it can
// never be deducted twice or silently replaced. Nothing here estimates a rate.
async function recordTransportCharge(requestId, admin, amountPaise, reason) {
  if (!Number.isInteger(amountPaise) || amountPaise < 0) {
    throw new AppError("Enter the return transport charge in whole paise (0 or more).", 400);
  }
  const note = String(reason || "").trim();
  await withRequest(requestId, async (client, request) => {
    if (request.request_type !== "RETURN") throw new AppError("Only return requests have a transport charge.", 409);
    if (!TRANSPORT_EDITABLE.includes(request.status)) {
      throw new AppError("The transport charge can only be recorded after approval and before the refund starts.", 409);
    }
    if (request.transport_charge_paise !== null && request.transport_charge_paise !== undefined) {
      throw new AppError("A transport charge has already been recorded for this request.", 409);
    }
    const customerPays = rules.payerFor(request.request_category || rules.CATEGORY.CUSTOMER_RETURN) === "CUSTOMER";
    if (customerPays && amountPaise === 0 && note.length < 3) {
      throw new AppError("A reason is required to record a return transport charge of ₹0.", 400);
    }
    if (!(await repo.setTransportCharge(request.id, { paise: amountPaise, adminId: admin.id, reason: note }, client))) {
      throw new AppError("A transport charge has already been recorded for this request.", 409);
    }
    await repo.insertChargeHistory(
      { requestId: request.id, kind: "RECORDED", paise: amountPaise, reason: note, adminId: admin.id },
      client,
    );
    const updated = await repo.lockRequest(request.id, client);
    const calculation = await calculateRefund(client, updated);
    await repo.insertEvent(
      {
        requestId: request.id,
        eventType: "TRANSPORT_CHARGE_RECORDED",
        actorType: "ADMIN",
        actorId: admin.id,
        note: `Return transport charge recorded: ₹${(amountPaise / 100).toFixed(2)}${note ? ` (${note})` : ""}.`,
        customerVisible: false,
        metadata: { amount_paise: amountPaise, reason: note || null, calculation_status: calculation.status },
      },
      client,
    );
  });
  return adminDetail(requestId);
}

// Corrects a charge that was already recorded. Only a customer return's charge
// can be corrected (wrong/damaged claims always use STORE), never once any
// refund exists, and only against the value the admin actually saw. Every change
// is appended to an immutable history; the request keeps just the latest value.
async function correctTransportCharge(requestId, admin, { amountPaise, expectedPaise, reason }) {
  if (!Number.isInteger(amountPaise) || amountPaise < 0) {
    throw new AppError("Enter the corrected transport charge in whole paise (0 or more).", 400);
  }
  if (!Number.isInteger(expectedPaise) || expectedPaise < 0) {
    throw new AppError("State the charge you are correcting.", 400);
  }
  const note = String(reason || "").trim();
  if (note.length < 3) throw new AppError("A reason is required to correct the transport charge.", 400);
  await withRequest(requestId, async (client, request) => {
    if (request.request_type !== "RETURN") throw new AppError("Only return requests have a transport charge.", 409);
    if (rules.payerFor(request.request_category || rules.CATEGORY.CUSTOMER_RETURN) !== "CUSTOMER") {
      throw new AppError("Wrong or damaged claims are paid by SGS; their transport charge is not corrected here.", 409);
    }
    if (request.transport_charge_paise === null || request.transport_charge_paise === undefined) {
      throw new AppError("No transport charge has been recorded yet; record it first.", 409);
    }
    if (!TRANSPORT_EDITABLE.includes(request.status) || (await repo.hasAnyRefund(request.id, client))) {
      throw new AppError("The transport charge can no longer be corrected because the refund has started.", 409);
    }
    const current = Number(request.transport_charge_paise);
    if (current !== expectedPaise) {
      throw new AppError("The transport charge was changed by someone else. Reload and try again.", 409);
    }
    if (amountPaise === current) throw new AppError("The corrected charge is the same as the current charge.", 409);
    if (!(await repo.replaceTransportCharge(request.id, { expectedPaise: current, paise: amountPaise, adminId: admin.id, reason: note }, client))) {
      throw new AppError("The transport charge was changed by someone else. Reload and try again.", 409);
    }
    await repo.insertChargeHistory(
      { requestId: request.id, kind: "CORRECTED", previousPaise: current, paise: amountPaise, reason: note, adminId: admin.id },
      client,
    );
    const updated = await repo.lockRequest(request.id, client);
    const calculation = await calculateRefund(client, updated);
    await repo.insertEvent(
      {
        requestId: request.id,
        eventType: "TRANSPORT_CHARGE_CORRECTED",
        actorType: "ADMIN",
        actorId: admin.id,
        note: `Return transport charge corrected from ₹${(current / 100).toFixed(2)} to ₹${(amountPaise / 100).toFixed(2)} (${note}).`,
        customerVisible: false,
        metadata: { previous_paise: current, amount_paise: amountPaise, reason: note, calculation_status: calculation.status },
      },
      client,
    );
  });
  return adminDetail(requestId);
}

async function arrangeShipment(requestId, admin, data) {
  await withRequest(requestId, async (client, request) => {
    if (await repo.getActiveShipment(request.id, client)) {
      throw new AppError("A return shipment is already recorded for this request.", 409);
    }
    try {
      await repo.insertShipment(request.id, data, admin.id, client);
    } catch (error) {
      if (error.code === "23505") {
        throw new AppError("That tracking number is already used by another return.", 409);
      }
      throw error;
    }
    await move(
      client,
      request,
      "RETURN_PICKUP_PENDING",
      admin,
      "RETURN_SHIPMENT_ARRANGED",
      `${data.carrier} return arranged manually${data.tracking_number ? ` (${data.tracking_number})` : ""}.`,
    );
  });
  return adminDetail(requestId);
}

async function updateShipment(requestId, admin, status, note) {
  await withRequest(requestId, async (client, request) => {
    const shipment = await repo.getActiveShipment(request.id, client);
    if (!shipment) throw new AppError("No return shipment is recorded.", 409);
    const order = ["PICKUP_ARRANGED", "PICKED_UP", "IN_TRANSIT", "RECEIVED"];
    if (order.indexOf(status) <= order.indexOf(shipment.status) || status === "RECEIVED") {
      throw new AppError("Invalid return shipment update.", 409);
    }
    await repo.updateShipmentStatus(shipment.id, status, client);
    const eventType = status === "PICKED_UP" ? "RETURN_PICKED_UP" : "RETURN_IN_TRANSIT";
    const text = note || (status === "PICKED_UP" ? "Return picked up." : "Return in transit.");
    if (request.status === "RETURN_IN_TRANSIT") {
      await repo.insertEvent(
        { requestId: request.id, eventType, actorType: "ADMIN", actorId: admin.id, note: text },
        client,
      );
    } else {
      await move(client, request, "RETURN_IN_TRANSIT", admin, eventType, text);
    }
  });
  return adminDetail(requestId);
}

async function confirmReceipt(requestId, admin, note) {
  await withRequest(requestId, async (client, request) => {
    const shipment = await repo.getActiveShipment(request.id, client);
    if (shipment) await repo.updateShipmentStatus(shipment.id, "RECEIVED", client);
    const received = await move(client, request, "RETURN_RECEIVED", admin, "RETURN_RECEIVED", note || "Return received.");
    await move(client, received, "INSPECTION_PENDING", admin, "INSPECTION_PENDING", "Awaiting inspection.", {
      customerVisible: false,
    });
  });
  return adminDetail(requestId);
}

async function inspect(requestId, admin, { outcome, notes }) {
  await withRequest(requestId, async (client, request) => {
    if (request.status !== "INSPECTION_PENDING") {
      throw new AppError("This request is not awaiting inspection.", 409);
    }
    await repo.upsertInspection(request.id, outcome, notes || "", admin.id, client);
    const to = outcome === "APPROVED" ? "INSPECTION_APPROVED" : "INSPECTION_REJECTED";
    const moved = await move(client, request, to, admin, "INSPECTED", notes || null);
    if (outcome === "APPROVED") {
      const next = request.request_type === "EXCHANGE" ? "EXCHANGE_REPLACEMENT_PENDING" : "REFUND_PENDING";
      await move(client, moved, next, admin, "NEXT_STEP", null, { customerVisible: false });
    }
  });
  return adminDetail(requestId);
}

async function closeRequest(requestId, admin, note) {
  await withRequest(requestId, (client, request) =>
    move(client, request, "CLOSED", admin, "CLOSED", note || "Request closed."),
  );
  return adminDetail(requestId);
}

/* ------------------------------ exchange replacement ------------------------------ */

const orderRepository = require("../repositories/orderRepository");

// Exchange = the SAME product, SAME variant and SAME quantity. Replacement
// items are derived only from the original order items attached to the request;
// no substitute can ever be chosen.
async function createReplacementOrder(requestId, admin) {
  try {
    await withRequest(requestId, async (client, request) => {
      if (request.request_type !== "EXCHANGE") throw new AppError("Only exchange requests have a replacement.", 409);
      if (request.status !== "EXCHANGE_REPLACEMENT_PENDING") {
        throw new AppError("This exchange is not ready for a replacement order.", 409);
      }
      if (request.replacement_order_id) throw new AppError("A replacement order already exists.", 409);
      const { rows: original } = await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [
        request.order_id,
      ]);
      const source = original[0];
      const { rows: items } = await client.query(
        `SELECT ri.quantity, oi.unit_price, oi.product_id, oi.variant_id,
                oi.product_name, oi.variant_name, oi.sku
         FROM return_request_items ri
         JOIN order_items oi ON oi.id = ri.order_item_id
         WHERE ri.request_id = $1
         ORDER BY oi.id`,
        [request.id],
      );
      if (!items.length) throw new AppError("The exchange has no items.", 409);
      const subtotal = items.reduce((sum, i) => sum + Number(i.unit_price) * i.quantity, 0);
      // Already paid for: no new payment, no shipping fee, no refund. The line
      // prices are kept for records and fully offset by the discount.
      const { rows } = await client.query(
        `INSERT INTO orders (
           user_id, guest_name, guest_mobile, is_guest_order, subtotal, discount,
           shipping_amount, tax_amount, total_amount, payment_status, payment_method,
           shipping_status, shipping_address, billing_address, shipping_service,
           shipping_carrier, shipping_service_name, delivery_method, exchange_request_id
         )
         VALUES ($1,$2,$3,$4,$5,$5,0,0,0,'PAID','EXCHANGE','CONFIRMED',$6,$7,$8,$9,$10,$11,$12)
         RETURNING id, order_number`,
        [
          source.user_id,
          source.guest_name,
          source.guest_mobile,
          source.is_guest_order,
          subtotal,
          source.shipping_address,
          source.billing_address,
          source.shipping_service,
          source.shipping_carrier,
          source.shipping_service_name,
          source.delivery_method,
          request.id,
        ],
      );
      const replacement = rows[0];
      const created = await orderRepository.createOrderItems(
        replacement.id,
        items.map((i) => ({
          productId: i.product_id,
          variantId: i.variant_id,
          name: i.product_name,
          variantName: i.variant_name,
          sku: i.sku,
          unitPrice: Number(i.unit_price),
          quantity: i.quantity,
          lineTotal: Number(i.unit_price) * i.quantity,
        })),
        client,
      );
      try {
        await orderRepository.reserveInventory(
          replacement.id,
          created.map((c, index) => ({ ...c, product_name: items[index].product_name })),
          new Date(Date.now() + 60 * 60 * 1000),
          client,
        );
        const reservations = await orderRepository.getReservations(replacement.id, client);
        if ((await orderRepository.commitReservedInventory(replacement.id, reservations, client)) === false) {
          throw new AppError("Replacement stock is no longer available.", 409);
        }
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 409) {
          const detail = error.errors?.[0]?.message ? ` ${error.errors[0].message}` : "";
          const failure = new AppError(
            `The exact product and variant cannot be reserved right now.${detail} The exchange stays pending; no substitute is used.`,
            409,
          );
          failure.stockShortfall = true;
          throw failure;
        }
        throw error;
      }
      await orderRepository.insertOrderStatusHistory(
        {
          orderId: replacement.id,
          status: "CONFIRMED",
          source: "ADMIN",
          description: `Replacement order for exchange ${request.reference}.`,
          actorId: admin.id,
          sourceKey: `exchange:${request.id}`,
        },
        client,
      );
      await client.query(
        "UPDATE return_requests SET replacement_order_id = $2, updated_at = NOW() WHERE id = $1",
        [request.id, replacement.id],
      );
      await repo.insertEvent(
        {
          requestId: request.id,
          eventType: "REPLACEMENT_ORDER_CREATED",
          actorType: "ADMIN",
          actorId: admin.id,
          note: `Replacement order ${replacement.order_number} created.`,
          metadata: { replacement_order_id: replacement.id },
        },
        client,
      );
      await move(client, request, "REPLACEMENT_PROCESSING", admin, "REPLACEMENT_PROCESSING", "Replacement is being prepared.");
    });
  } catch (error) {
    if (error.stockShortfall) {
      await repo.insertEvent({
        requestId,
        eventType: "REPLACEMENT_STOCK_UNAVAILABLE",
        actorType: "ADMIN",
        actorId: admin.id,
        note: error.message,
        customerVisible: false,
      });
    }
    throw error;
  }
  return adminDetail(requestId);
}

// Moves the exchange forward from the replacement order's own tracking. The
// outbound workflow (Delhivery/DTDC booking, Rapido manual updates) is unchanged.
async function syncReplacement(requestId, admin) {
  await withRequest(requestId, async (client, request) => {
    if (!["REPLACEMENT_PROCESSING", "REPLACEMENT_DISPATCH_FAILED"].includes(request.status) || !request.replacement_order_id) {
      return;
    }
    const { rows } = await client.query("SELECT shipping_status FROM orders WHERE id = $1", [
      request.replacement_order_id,
    ]);
    if (["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(rows[0]?.shipping_status)) {
      await move(client, request, "REPLACEMENT_SHIPPED", admin, "REPLACEMENT_SHIPPED", "Replacement shipped.");
    }
  });
  return adminDetail(requestId);
}

async function markDispatchFailed(requestId, admin, note) {
  if (!note || !note.trim()) throw new AppError("A note describing the failure is required.", 400);
  await withRequest(requestId, (client, request) =>
    move(client, request, "REPLACEMENT_DISPATCH_FAILED", admin, "REPLACEMENT_DISPATCH_FAILED", note.trim()),
  );
  return adminDetail(requestId);
}

async function retryDispatch(requestId, admin, note) {
  await withRequest(requestId, (client, request) => {
    if (request.status !== "REPLACEMENT_DISPATCH_FAILED") {
      throw new AppError("Only a failed dispatch can be retried.", 409);
    }
    return move(client, request, "REPLACEMENT_PROCESSING", admin, "REPLACEMENT_DISPATCH_RETRY", note || "Dispatch retried.");
  });
  return adminDetail(requestId);
}

async function markPickupFailed(requestId, admin, note) {
  if (!note || !note.trim()) throw new AppError("A note describing the failure is required.", 400);
  await withRequest(requestId, async (client, request) => {
    const shipment = await repo.getActiveShipment(request.id, client);
    await move(client, request, "RETURN_PICKUP_FAILED", admin, "RETURN_PICKUP_FAILED", note.trim());
    if (shipment) await repo.updateShipmentStatus(shipment.id, "CANCELLED", client);
  });
  return adminDetail(requestId);
}

async function completeExchange(requestId, admin) {
  await withRequest(requestId, async (client, request) => {
    if (!request.replacement_order_id) throw new AppError("No replacement order exists yet.", 409);
    const { rows } = await client.query("SELECT shipping_status FROM orders WHERE id = $1", [
      request.replacement_order_id,
    ]);
    if (rows[0]?.shipping_status !== "DELIVERED") {
      throw new AppError("The replacement must be delivered before the exchange can be completed.", 409);
    }
    await move(client, request, "EXCHANGE_COMPLETED", admin, "EXCHANGE_COMPLETED", "Replacement delivered.");
  });
  return adminDetail(requestId);
}

/* ---------------------------------- refunds -------------------------------- */

async function applyRefundOutcome(client, refundRow, gatewayRefund, admin) {
  const status = String(gatewayRefund.status || "").toLowerCase();
  const fields = {
    razorpayRefundId: gatewayRefund.id,
    gatewayStatus: status,
  };
  if (status === "processed") {
    fields.status = "PROCESSED";
  } else if (status === "failed") {
    fields.status = "FAILED";
    fields.failureReason = "Razorpay reported the refund as failed.";
  } else {
    fields.status = "PROCESSING";
  }
  const updated = await repo.updateRefund(refundRow.id, fields, client);
  const request = await repo.lockRequest(refundRow.request_id, client);
  if (updated.status === "PROCESSED" && request.status === "REFUND_PROCESSING") {
    await repo.syncOrderPaymentStatus(request.order_id, updated.payment_id, client);
    await move(client, request, "REFUNDED", admin, "REFUND_CONFIRMED", "Refund confirmed by Razorpay.", {
      metadata: { refund_id: refundRow.id },
    });
  } else if (updated.status === "FAILED" && request.status === "REFUND_PROCESSING") {
    await move(client, request, "REFUND_PENDING", admin, "REFUND_FAILED", "Refund failed; it can be retried.", {
      customerVisible: false,
      metadata: { refund_id: refundRow.id },
    });
  }
  return updated;
}

function isDefiniteRejection(error) {
  const code = Number(error?.statusCode);
  return code >= 400 && code < 500 && code !== 408 && code !== 429;
}

async function initiateRefund(requestId, admin, { amount_paise: requestedPaise, confirm }) {
  if (confirm !== true) throw new AppError("Refund must be explicitly confirmed.", 400);
  const api = gateway();
  let prepared;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const request = await repo.lockRequest(requestId, client);
    if (!request) throw new AppError("Request not found.", 404);
    if (request.request_type !== "RETURN") throw new AppError("Only return requests can be refunded.", 409);
    if (request.status !== "REFUND_PENDING") {
      throw new AppError("This request is not ready for a refund.", 409);
    }
    await repo.lockOrderRow(request.order_id, client);
    const payment = await repo.getCapturedPayment(request.order_id, client);
    if (!payment || !payment.gateway_amount_paise) {
      throw new AppError("No captured Razorpay payment exists for this order; refund manually.", 409);
    }
    if (/cod|cash/i.test(payment.method || "")) {
      throw new AppError("Cash-on-delivery orders are not refunded through Razorpay.", 409);
    }
    // The refund is always recalculated from persisted data under the request lock,
    // so the amount sent to Razorpay is exactly the amount the customer was shown.
    const calculation = await calculateRefund(client, request);
    // No manual amount can bypass the calculation: a customer return cannot be
    // refunded until its actual transport charge has been recorded.
    if (calculation.status !== "COMPUTED") {
      throw new AppError(`${calculation.reason} Record the return transport charge first.`, 409);
    }
    if (requestedPaise !== undefined && requestedPaise !== null && requestedPaise !== calculation.final_refund_paise) {
      throw new AppError(
        `The refund must match the calculated amount of ₹${(calculation.final_refund_paise / 100).toFixed(2)}.`,
        400,
      );
    }
    const amount = calculation.final_refund_paise;
    if (amount <= 0) throw new AppError("No refund is due for this request after deductions.", 409);
    const committed = await repo.committedRefundPaise(payment.id, client);
    const remaining = Number(payment.gateway_amount_paise) - committed;
    if (!Number.isInteger(amount) || amount <= 0) throw new AppError("Invalid refund amount.", 400);
    if (amount > remaining) {
      throw new AppError("Refund exceeds the remaining captured amount.", 409);
    }
    const attempt = (await repo.countRefundAttempts(request.id, client)) + 1;
    const refund = await repo.insertRefund(
      {
        requestId: request.id,
        paymentId: payment.id,
        razorpayPaymentId: payment.razorpay_payment_id,
        amountPaise: amount,
        currency: payment.gateway_currency || "INR",
        idempotencyKey: `sgs-refund-${request.id}-${attempt}`,
        adminId: admin.id,
        calculation,
      },
      client,
    );
    await move(client, request, "REFUND_PROCESSING", admin, "REFUND_INITIATED", `Refund of ₹${(amount / 100).toFixed(2)} initiated.`, {
      metadata: { refund_id: refund.id },
    });
    await client.query("COMMIT");
    prepared = { refund, reference: request.reference };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23505") {
      throw new AppError("A refund is already in progress for this request.", 409);
    }
    if (error.code === "23514") {
      throw new AppError("Refund exceeds the remaining captured amount.", 409);
    }
    throw error;
  } finally {
    client.release();
  }

  const { refund, reference } = prepared;
  let gatewayRefund;
  try {
    gatewayRefund = await api.payments.refund(refund.razorpay_payment_id, {
      amount: Number(refund.amount_paise),
      speed: "normal",
      receipt: refund.idempotency_key.slice(0, 40),
      notes: { sgs_refund_key: refund.idempotency_key, sgs_reference: reference },
    });
  } catch (error) {
    const definite = isDefiniteRejection(error);
    const fixed = await pool.connect();
    try {
      await fixed.query("BEGIN");
      const row = await repo.lockRefund(refund.id, fixed);
      const reason = definite
        ? "Razorpay rejected the refund request."
        : "The refund outcome is unknown; reconcile before retrying.";
      await repo.updateRefund(
        row.id,
        { status: definite ? "FAILED" : "UNKNOWN", failureReason: reason },
        fixed,
      );
      if (definite) {
        const request = await repo.lockRequest(requestId, fixed);
        await move(fixed, request, "REFUND_PENDING", admin, "REFUND_FAILED", reason, {
          customerVisible: false,
          metadata: { refund_id: row.id },
        });
      }
      await fixed.query("COMMIT");
    } catch (inner) {
      await fixed.query("ROLLBACK").catch(() => {});
      throw inner;
    } finally {
      fixed.release();
    }
    throw new AppError(
      definite
        ? "Razorpay rejected the refund. You can retry."
        : "The refund result is unknown. Use reconcile to check before retrying.",
      definite ? 502 : 504,
    );
  }

  const finish = await pool.connect();
  try {
    await finish.query("BEGIN");
    const row = await repo.lockRefund(refund.id, finish);
    await applyRefundOutcome(finish, row, gatewayRefund, admin);
    await finish.query("COMMIT");
  } catch (error) {
    await finish.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    finish.release();
  }
  return adminDetail(requestId);
}

async function reconcileRefund(requestId, admin) {
  const api = gateway();
  const client = await pool.connect();
  let open;
  try {
    const refunds = await repo.refundsOfRequest(requestId, client);
    open = refunds.filter((r) => ["PENDING", "PROCESSING", "UNKNOWN"].includes(r.status));
  } finally {
    client.release();
  }
  for (const refund of open) {
    let remote = null;
    let lookedUp = false;
    try {
      if (refund.razorpay_refund_id) {
        remote = await api.refunds.fetch(refund.razorpay_refund_id);
        lookedUp = true;
      } else {
        const list = await api.payments.fetchMultipleRefund(refund.razorpay_payment_id, {});
        lookedUp = true;
        remote =
          (list.items || []).find((r) => r.notes?.sgs_refund_key === refund.idempotency_key) || null;
      }
    } catch {
      continue; // still unknown; leave untouched
    }
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      const row = await repo.lockRefund(refund.id, tx);
      if (remote) {
        await applyRefundOutcome(tx, row, remote, admin);
      } else if (lookedUp && row.status !== "FAILED") {
        await repo.updateRefund(row.id, { status: "FAILED", failureReason: "No matching refund exists at Razorpay." }, tx);
        const request = await repo.lockRequest(requestId, tx);
        if (request.status === "REFUND_PROCESSING") {
          await move(tx, request, "REFUND_PENDING", admin, "REFUND_RECONCILED_NOT_FOUND", "No refund found at Razorpay; retry allowed.", {
            customerVisible: false,
            metadata: { refund_id: row.id },
          });
        }
      }
      await tx.query("COMMIT");
    } catch (error) {
      await tx.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
  }
  return adminDetail(requestId);
}

// Called by the verified Razorpay webhook (signature checked by the caller).
async function handleRefundWebhook(event) {
  const entity = event.payload?.refund?.entity;
  if (!entity?.id) throw new AppError("Razorpay refund payload is incomplete.", 400);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let row = await repo.findRefundByGatewayId(entity.id, client);
    if (!row && entity.notes?.sgs_refund_key) {
      row = await repo.findRefundByIdempotencyKey(String(entity.notes.sgs_refund_key), client);
    }
    if (!row) {
      await client.query("COMMIT");
      return { handled: false };
    }
    const wanted =
      event.event === "refund.processed"
        ? { ...entity, status: "processed" }
        : event.event === "refund.failed"
          ? { ...entity, status: "failed" }
          : entity;
    if (row.status === "PROCESSED") {
      await client.query("COMMIT");
      return { handled: true, duplicate: true };
    }
    await applyRefundOutcome(client, row, wanted, null);
    await client.query("COMMIT");
    return { handled: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  eligibility, // exported for unit tests only
  REASONS,
  TRANSITIONS,
  setGateway,
  normalizeOrderNumber,
  normalizePhone,
  lookupOrder,
  submitSimpleRequest,
  getOrderByToken,
  submitRequest,
  listMine,
  getMine,
  listByToken,
  getPublicPolicy,
  getAdminPolicy,
  savePolicy,
  getPolicyHistory,
  getPolicyVersion,
  adminList,
  adminStats,
  adminDetail,
  approve,
  reject,
  arrangeShipment,
  updateShipment,
  confirmReceipt,
  inspect,
  closeRequest,
  recordTransportCharge,
  correctTransportCharge,
  createReplacementOrder,
  syncReplacement,
  markDispatchFailed,
  retryDispatch,
  markPickupFailed,
  completeExchange,
  initiateRefund,
  reconcileRefund,
  handleRefundWebhook,
};
