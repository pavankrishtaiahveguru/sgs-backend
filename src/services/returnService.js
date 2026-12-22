const jwt = require("jsonwebtoken");
const pool = require("../config/database");
const { env } = require("../config/env");
const AppError = require("../utils/appError");
const repo = require("../repositories/returnRepository");
const razorpayConfig = require("../config/razorpay");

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
  const deliveredAt = order.delivered_at ? new Date(order.delivered_at) : null;
  const ageDays = deliveredAt ? (Date.now() - deliveredAt.getTime()) / 86400000 : null;
  const windows = {
    RETURN: policy.return_window_days,
    EXCHANGE: policy.exchange_window_days,
  };
  const open = {};
  for (const type of ["RETURN", "EXCHANGE"]) {
    open[type] = !windows[type] || ageDays === null || ageDays <= windows[type];
  }
  if (!open.RETURN && !open.EXCHANGE) {
    return { eligible: false, reason: "WINDOW_CLOSED", message: "The request window for this order has closed." };
  }
  return { eligible: true, allowed_types: Object.keys(open).filter((t) => open[t]) };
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

function customerRequestView(row, events, refunds) {
  return {
    id: row.id,
    reference: row.reference,
    type: row.request_type,
    status: row.status,
    order_number: row.order_number,
    reason_code: row.reason_code,
    comments: row.comments,
    rejection_reason: row.rejection_reason,
    customer_message: row.customer_message,
    requested_at: row.requested_at,
    updated_at: row.updated_at,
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

async function submitRequest(token, payload) {
  const orderId = orderIdFromToken(token);
  if (!payload.simple && !REASONS.includes(payload.reason_code)) {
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
    if (!check.allowed_types.includes(payload.type)) {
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
      if (requested.quantity > item.eligible_quantity) {
        throw new AppError(
          `Only ${item.eligible_quantity} unit(s) of "${item.product_name}" can still be requested.`,
          409,
        );
      }
      const row = {
        orderItemId: item.order_item_id,
        quantity: requested.quantity,
        unitPrice: item.unit_price,
      };
      resolved.push(row);
    }
    const request = await repo.insertRequest(
      {
        type: payload.type,
        orderId,
        userId: order.user_id,
        reasonCode: payload.reason_code,
        comments: (payload.comments || "").trim(),
        policyId: policy.id,
        policySnapshot: policyView(policy),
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
        note: "Request submitted.",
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

/* ----------------------------------- admin --------------------------------- */

async function adminList(filters) {
  const { rows, total } = await repo.listAdmin(filters);
  return {
    requests: rows.map((row) => ({
      id: row.id,
      reference: row.reference,
      type: row.request_type,
      status: row.status,
      order_number: row.order_number,
      customer_name: row.customer_name,
      customer_phone: row.customer_phone,
      products: row.items.map((item) => `${item.product_name} × ${item.quantity}`),
      requested_at: row.requested_at,
      courier: row.return_shipment?.carrier || null,
    })),
    total,
    page: filters.page,
    limit: filters.limit,
  };
}

async function adminStats(type) {
  return repo.counts(type);
}

async function adminDetail(requestId) {
  const row = await repo.getById(requestId);
  if (!row) throw new AppError("Request not found.", 404);
  const [events, refunds] = await Promise.all([
    repo.getEvents(requestId, false),
    repo.getRefunds(requestId),
  ]);
  const { rows: inspection } = await pool.query(
    "SELECT outcome, notes, inspected_at FROM return_inspections WHERE request_id = $1",
    [requestId],
  );
  return {
    ...row,
    refunded_paise: Number(row.refunded_paise),
    inspection: inspection[0] || null,
    refunds,
    history: events,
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

async function approve(requestId, admin, note) {
  await withRequest(requestId, (client, request) =>
    move(client, request, "APPROVED", admin, "APPROVED", note, { customerMessage: note }),
  );
  return adminDetail(requestId);
}

async function reject(requestId, admin, reason) {
  if (!reason || !reason.trim()) throw new AppError("A rejection reason is required.", 400);
  await withRequest(requestId, (client, request) =>
    move(client, request, "REJECTED", admin, "REJECTED", reason.trim(), {
      rejectionReason: reason.trim(),
    }),
  );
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

function defaultRefundPaise(items) {
  return items.reduce(
    (sum, item) => sum + Math.round(Number(item.unit_price) * 100) * Number(item.quantity),
    0,
  );
}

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
    const items = await repo.getItemsForRefund(request.id, client);
    const amount = requestedPaise ?? defaultRefundPaise(items);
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
