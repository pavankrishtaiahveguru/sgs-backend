// Pure business rules for Return & Exchange: deadlines, derived approval state
// and refund arithmetic. No I/O, so every rule is unit-testable. All money is
// integer paise; BigInt is used for the discount split because
// discount x line total can exceed Number.MAX_SAFE_INTEGER.

const HOUR_MS = 3600 * 1000;

const CATEGORY = Object.freeze({
  WRONG_DAMAGED: "WRONG_DAMAGED",
  CUSTOMER_RETURN: "CUSTOMER_RETURN",
  EXCHANGE: "EXCHANGE",
});

// Wrong / damaged / defective claims: the CUSTOMER may submit within 48 hours of
// the recorded delivery. This limits submission only, never an admin decision.
const WRONG_DAMAGED_WINDOW_HOURS = 48;
// Customer-initiated returns: the ADMIN review SLA (not a customer window).
const ADMIN_APPROVAL_SLA_HOURS = 24;

const ISSUE_TYPES = Object.freeze({
  WRONG_ITEM: "WRONG_ITEM",
  DAMAGED_ITEM: "DAMAGED_ITEM",
  DEFECTIVE_ITEM: "DEFECTIVE_ITEM",
});
// Existing reason codes stay in use so legacy filters, labels and reports work.
const ISSUE_REASON_CODE = Object.freeze({
  WRONG_ITEM: "WRONG_ITEM",
  DAMAGED_ITEM: "DAMAGED",
  DEFECTIVE_ITEM: "DEFECTIVE",
});

const toMs = (value) => (value instanceof Date ? value.getTime() : new Date(value).getTime());

// Inclusive: a submission at exactly start + hours is still inside the window.
function withinWindow(start, now, hours) {
  const startMs = toMs(start);
  const nowMs = toMs(now);
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs)) return false;
  return nowMs <= startMs + hours * HOUR_MS;
}

function addHours(value, hours) {
  const ms = toMs(value);
  return Number.isFinite(ms) ? new Date(ms + hours * HOUR_MS) : null;
}

function remainingMs(deadline, now) {
  if (!deadline) return null;
  return toMs(deadline) - toMs(now);
}

// PENDING_APPROVAL / OVERDUE / APPROVED / REJECTED. Derived from the stored
// status and the database clock; nothing is ever written because of it.
function approvalState(request, now) {
  if (request.status === "REQUESTED") {
    const left = remainingMs(request.admin_approval_deadline, now);
    return left !== null && left < 0 ? "OVERDUE" : "PENDING_APPROVAL";
  }
  if (request.status === "REJECTED" || (request.status === "CLOSED" && request.rejection_reason)) {
    return "REJECTED";
  }
  return "APPROVED";
}

/* --------------------------------- refunds -------------------------------- */

const big = (value) => BigInt(value);

// Largest-remainder split of `total` across `weights` (all integer paise). The
// parts always add up to exactly `total`; ties go to the earlier index.
function splitProportionally(total, weights) {
  const totalBig = big(total);
  const weightSum = weights.reduce((sum, w) => sum + big(w), 0n);
  if (totalBig <= 0n || weightSum <= 0n) return weights.map(() => 0n);
  const parts = weights.map((w) => (totalBig * big(w)) / weightSum);
  let leftover = totalBig - parts.reduce((sum, p) => sum + p, 0n);
  const order = weights
    .map((w, index) => ({ index, remainder: (totalBig * big(w)) % weightSum }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (let i = 0; leftover > 0n && i < order.length; i += 1, leftover -= 1n) {
    parts[order[i].index] += 1n;
  }
  return parts;
}

// Discount attributable to units [prior, prior + quantity) of a line, using a
// cumulative floor so that returning every unit adds up to the whole line
// discount exactly (no paise lost or created across partial returns).
function lineDiscountForUnits(lineDiscount, orderedQuantity, prior, quantity) {
  const share = (units) => (big(lineDiscount) * big(units)) / big(orderedQuantity);
  return Number(share(prior + quantity) - share(prior));
}

/**
 * @param {object} input
 * @param {Array<{order_item_id:string, unit_price_paise:number, ordered_quantity:number}>} input.orderLines  every line of the order
 * @param {Array<{order_item_id:string, quantity:number, prior_quantity:number}>} input.requestItems
 * @param {number} input.orderDiscountPaise  persisted orders.discount
 * @param {string} input.category
 * @param {number|null} input.recordedTransportPaise  actual return transport charge recorded by an admin
 */
// The transport payer is decided by the request category alone. The policy's
// reverse_shipping_payer is deliberately NOT consulted, so an old or edited
// snapshot can never change who pays.
function payerFor(category) {
  if (category === CATEGORY.WRONG_DAMAGED) return "STORE";
  if (category === CATEGORY.CUSTOMER_RETURN) return "CUSTOMER";
  return null; // exchanges have no refund
}

function computeRefund({ orderLines, requestItems, orderDiscountPaise, category, recordedTransportPaise }) {
  if (category === CATEGORY.EXCHANGE) throw new Error("Exchanges have no refund calculation.");
  const gross = orderLines.map((line) => line.unit_price_paise * line.ordered_quantity);
  const lineDiscounts = splitProportionally(orderDiscountPaise || 0, gross);
  const discountByLine = new Map(orderLines.map((line, i) => [line.order_item_id, Number(lineDiscounts[i])]));
  const lineById = new Map(orderLines.map((line) => [line.order_item_id, line]));

  const items = requestItems.map((item) => {
    const line = lineById.get(item.order_item_id);
    if (!line) throw new Error("Request item is not part of the order.");
    const itemGross = line.unit_price_paise * item.quantity;
    const discount = lineDiscountForUnits(
      discountByLine.get(item.order_item_id),
      line.ordered_quantity,
      item.prior_quantity || 0,
      item.quantity,
    );
    return {
      order_item_id: item.order_item_id,
      quantity: item.quantity,
      unit_price_paise: line.unit_price_paise,
      gross_paise: itemGross,
      discount_paise: discount,
      net_paise: itemGross - discount,
    };
  });

  const originalItem = items.reduce((sum, i) => sum + i.gross_paise, 0);
  const allocatedDiscount = items.reduce((sum, i) => sum + i.discount_paise, 0);
  const refundableItem = originalItem - allocatedDiscount;

  const payer = payerFor(category);

  const base = {
    version: 1,
    category,
    items,
    original_item_paise: originalItem,
    allocated_discount_paise: allocatedDiscount,
    refundable_item_paise: refundableItem,
    transport_payer: payer,
    recorded_transport_charge_paise: recordedTransportPaise ?? null,
  };

  if (payer === "STORE") {
    return {
      ...base,
      status: "COMPUTED",
      customer_transport_deduction_paise: 0,
      final_refund_paise: Math.max(0, refundableItem),
    };
  }
  if (payer === "CUSTOMER") {
    if (recordedTransportPaise === null || recordedTransportPaise === undefined) {
      return {
        ...base,
        status: "TRANSPORT_CHARGE_REQUIRED",
        customer_transport_deduction_paise: null,
        final_refund_paise: null,
        reason:
          "Customer-initiated returns deduct the actual return transport charge, and no charge has been recorded for this request yet.",
      };
    }
    // Never refund less than zero; the deduction is capped at what is refundable.
    const deduction = Math.min(recordedTransportPaise, Math.max(0, refundableItem));
    return {
      ...base,
      status: "COMPUTED",
      customer_transport_deduction_paise: deduction,
      uncovered_transport_paise: recordedTransportPaise - deduction,
      final_refund_paise: Math.max(0, refundableItem - deduction),
    };
  }
  throw new Error("Unknown request category.");
}

module.exports = {
  CATEGORY,
  ISSUE_TYPES,
  ISSUE_REASON_CODE,
  WRONG_DAMAGED_WINDOW_HOURS,
  ADMIN_APPROVAL_SLA_HOURS,
  payerFor,
  withinWindow,
  addHours,
  remainingMs,
  approvalState,
  splitProportionally,
  lineDiscountForUnits,
  computeRefund,
};
