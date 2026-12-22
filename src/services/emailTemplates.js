// Branded transactional email templates. Code owns layout and structure; admins
// may only change the subject and the intro paragraph, and only with the
// placeholders listed in ALLOWED_PLACEHOLDERS. Every value is HTML-escaped.
const { env } = require("../config/env");

const BRAND = {
  ivory: "#FCF8F2",
  card: "#FFFFFF",
  brown: "#21130D",
  muted: "#6B5A4E",
  gold: "#C99524",
  line: "#E5D8C8",
};

const ALLOWED_PLACEHOLDERS = [
  "customer_name",
  "order_number",
  "reference",
  "store_name",
  "request_type",
  "amount",
  "replacement_order_number",
];

const STORE_NAME = "Shringar General Store";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const isReturn = (ctx) => ctx.request_type !== "EXCHANGE";
const typeWord = (ctx) => (isReturn(ctx) ? "return" : "exchange");

// key -> definition. `customerFacing` templates need a recipient; `admin` go to ADMIN_NOTIFICATION_EMAIL.
const TEMPLATES = {
  ORDER_PLACED: {
    label: "Order placed", group: "Order", subject: "We've received your order {{order_number}}",
    heading: "Order received", intro: "Thank you, {{customer_name}}. We have received your order {{order_number}}.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total], ["Payment", c.payment_method]], cta: "order",
  },
  ORDER_CONFIRMED: {
    label: "Order confirmed", group: "Order", subject: "Your order {{order_number}} is confirmed",
    heading: "Order confirmed", intro: "Thank you, {{customer_name}}. Your order {{order_number}} is confirmed and will be prepared soon.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total], ["Payment", c.payment_method]], cta: "order",
  },
  ORDER_PROCESSING: {
    label: "Order processing", group: "Order", subject: "We're preparing your order {{order_number}}",
    heading: "Preparing your order", intro: "Hello {{customer_name}}, we have started preparing order {{order_number}}.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total]], cta: "order",
  },
  ORDER_CANCELLED: {
    label: "Order cancelled", group: "Order", subject: "Your order {{order_number}} was cancelled",
    heading: "Order cancelled", intro: "Hello {{customer_name}}, order {{order_number}} has been cancelled.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total]], cta: "order",
  },
  PAYMENT_SUCCESSFUL: {
    label: "Payment successful", group: "Payment", subject: "Payment received for order {{order_number}}",
    heading: "Payment received", intro: "Hello {{customer_name}}, we have received your payment for order {{order_number}}.",
    items: false, details: (c) => [["Order", c.order_number], ["Amount paid", c.total], ["Payment method", c.payment_method]], cta: "order",
  },
  PAYMENT_FAILED: {
    label: "Payment failed", group: "Payment", subject: "Payment for order {{order_number}} was not completed",
    heading: "Payment unsuccessful", intro: "Hello {{customer_name}}, your payment for order {{order_number}} could not be completed. No order will be shipped until payment succeeds.",
    items: false, details: (c) => [["Order", c.order_number], ["Amount", c.total]], cta: "shop",
  },
  ORDER_SHIPPED: {
    label: "Order shipped", group: "Delivery", subject: "Your order {{order_number}} has been shipped",
    heading: "On its way", intro: "Hello {{customer_name}}, order {{order_number}} has been handed over for delivery.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  ORDER_OUT_FOR_DELIVERY: {
    label: "Out for delivery", group: "Delivery", subject: "Order {{order_number}} is out for delivery",
    heading: "Out for delivery", intro: "Hello {{customer_name}}, order {{order_number}} is out for delivery today.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  ORDER_DELIVERED: {
    label: "Order delivered", group: "Delivery", subject: "Order {{order_number}} was delivered",
    heading: "Delivered", intro: "Hello {{customer_name}}, order {{order_number}} has been delivered. We hope you love it.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label]], cta: "order",
  },
  DELIVERY_FAILED: {
    label: "Delivery attempt failed", group: "Delivery", subject: "Delivery attempt for order {{order_number}} was unsuccessful",
    heading: "Delivery not completed", intro: "Hello {{customer_name}}, the delivery partner could not complete delivery of order {{order_number}}. The delivery may be attempted again.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  RETURNING_TO_ORIGIN: {
    label: "Returning to origin", group: "Delivery", subject: "Order {{order_number}} is being returned to the store",
    heading: "Shipment returning to us", intro: "Hello {{customer_name}}, the delivery partner is returning order {{order_number}} to the store. Please contact us if you would like to arrange redelivery.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  RETURNED_TO_ORIGIN: {
    label: "Returned to origin", group: "Delivery", subject: "Order {{order_number}} was returned to the store",
    heading: "Shipment returned to the store", intro: "Hello {{customer_name}}, order {{order_number}} was returned to the store and was not delivered. Please contact us to arrange the next step.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label]], cta: "order",
  },
  REQUEST_RECEIVED: {
    label: "Return / exchange request received", group: "Return & Exchange", subject: "We received your {{request_type}} request {{reference}}",
    heading: "Request received", intro: "Hello {{customer_name}}, we have received your {{request_type}} request {{reference}} for order {{order_number}}. Our team will review it and contact you within 24 hours.",
    items: true, details: (c) => [["Request", c.reference], ["Type", c.request_type_label], ["Order", c.order_number]], cta: "request",
  },
  REQUEST_APPROVED: {
    label: "Request approved", group: "Return & Exchange", subject: "Your {{request_type}} request {{reference}} is approved",
    heading: "Request approved", intro: "Hello {{customer_name}}, your {{request_type}} request {{reference}} has been approved. We will share the next steps for sending the item back.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number]], note: true, cta: "request",
  },
  REQUEST_REJECTED: {
    label: "Request rejected", group: "Return & Exchange", subject: "Update on your {{request_type}} request {{reference}}",
    heading: "Request not approved", intro: "Hello {{customer_name}}, we are unable to approve your {{request_type}} request {{reference}}.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Reason", c.rejection_reason]], cta: "request",
  },
  RETURN_PICKUP_ARRANGED: {
    label: "Return pickup arranged", group: "Return & Exchange", subject: "Pickup arranged for {{request_type}} request {{reference}}",
    heading: "Return pickup arranged", intro: "Hello {{customer_name}}, we have arranged the return of your item for request {{reference}}.",
    items: false, details: (c) => [["Request", c.reference], ["Courier", c.carrier_label], ["Tracking number", c.tracking_number], ["Instructions", c.instructions]], cta: "request",
  },
  RETURN_IN_TRANSIT: {
    label: "Return in transit", group: "Return & Exchange", subject: "Your returned item for {{reference}} is on its way to us",
    heading: "Return in transit", intro: "Hello {{customer_name}}, your item for request {{reference}} is on its way back to the store.",
    items: false, details: (c) => [["Request", c.reference], ["Tracking number", c.tracking_number]], cta: "request",
  },
  RETURN_PICKUP_FAILED: {
    label: "Return pickup failed", group: "Return & Exchange", subject: "We could not collect your item for request {{reference}}",
    heading: "Pickup not completed", intro: "Hello {{customer_name}}, the pickup for request {{reference}} could not be completed. We will arrange it again; please contact us if you need to change the pickup details.",
    items: false, details: (c) => [["Request", c.reference]], cta: "request",
  },
  RETURN_RECEIVED: {
    label: "Return received", group: "Return & Exchange", subject: "We received your item for request {{reference}}",
    heading: "Item received", intro: "Hello {{customer_name}}, we have received the item for request {{reference}}. It will now be inspected.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number]], cta: "request",
  },
  INSPECTION_APPROVED: {
    label: "Inspection approved", group: "Return & Exchange", subject: "Inspection approved for request {{reference}}",
    heading: "Inspection approved", intro: "Hello {{customer_name}}, the inspection for request {{reference}} is approved. We will now continue with your {{request_type}}.",
    items: false, details: (c) => [["Request", c.reference], ["Next step", c.request_type === "EXCHANGE" ? "Replacement being prepared" : "Refund review"]], cta: "request",
  },
  INSPECTION_REJECTED: {
    label: "Inspection rejected", group: "Return & Exchange", subject: "Inspection result for request {{reference}}",
    heading: "Inspection not approved", intro: "Hello {{customer_name}}, the returned item for request {{reference}} did not pass inspection. Please contact us for details.",
    items: false, details: (c) => [["Request", c.reference]], cta: "request",
  },
  EXCHANGE_REPLACEMENT_PROCESSING: {
    label: "Replacement processing", group: "Return & Exchange", subject: "Your replacement for {{reference}} is being prepared",
    heading: "Replacement being prepared", intro: "Hello {{customer_name}}, we are preparing the same item as a replacement for exchange {{reference}}. This is an exchange: you will not be charged again.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number]], cta: "request",
  },
  REPLACEMENT_SHIPPED: {
    label: "Replacement shipped", group: "Return & Exchange", subject: "Your replacement for {{reference}} has been shipped",
    heading: "Replacement shipped", intro: "Hello {{customer_name}}, your replacement for exchange {{reference}} is on its way. This is an exchange, not a new purchase; there is no extra charge.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "request",
  },
  REPLACEMENT_OUT_FOR_DELIVERY: {
    label: "Replacement out for delivery", group: "Return & Exchange", subject: "Your replacement for {{reference}} is out for delivery",
    heading: "Replacement out for delivery", intro: "Hello {{customer_name}}, your replacement for exchange {{reference}} is out for delivery today. There is no extra charge for this exchange.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number], ["Tracking number", c.tracking_number]], cta: "request",
  },
  REPLACEMENT_DELIVERED: {
    label: "Replacement delivered", group: "Return & Exchange", subject: "Your replacement for {{reference}} was delivered",
    heading: "Replacement delivered", intro: "Hello {{customer_name}}, your replacement for exchange {{reference}} has been delivered.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number]], cta: "request",
  },
  REPLACEMENT_DELIVERY_FAILED: {
    label: "Replacement delivery failed", group: "Return & Exchange", subject: "Delivery of your replacement for {{reference}} was unsuccessful",
    heading: "Replacement delivery not completed", intro: "Hello {{customer_name}}, the delivery of your replacement for exchange {{reference}} could not be completed. It may be attempted again.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number], ["Tracking number", c.tracking_number]], cta: "request",
  },
  EXCHANGE_REPLACEMENT_DISPATCH_FAILED: {
    label: "Replacement dispatch failed", group: "Return & Exchange", subject: "Delay with the replacement for {{reference}}",
    heading: "Replacement delayed", intro: "Hello {{customer_name}}, there was a problem dispatching your replacement for exchange {{reference}}. We are working on it and will update you.",
    items: false, details: (c) => [["Exchange", c.reference]], cta: "request",
  },
  EXCHANGE_COMPLETED: {
    label: "Exchange completed", group: "Return & Exchange", subject: "Your exchange {{reference}} is complete",
    heading: "Exchange completed", intro: "Hello {{customer_name}}, your replacement has been delivered and exchange {{reference}} is complete. Thank you for your patience.",
    items: false, details: (c) => [["Exchange", c.reference], ["Order", c.order_number]], cta: "request",
  },
  REFUND_PROCESSING: {
    label: "Refund processing", group: "Refund", subject: "Your refund for request {{reference}} is being processed",
    heading: "Refund processing", intro: "Hello {{customer_name}}, we have started a refund of {{amount}} for request {{reference}}. We will email you again when the payment provider confirms it is complete.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Amount", c.amount]], cta: "request",
  },
  REFUND_COMPLETED: {
    label: "Refund completed", group: "Refund", subject: "Your refund of {{amount}} is complete",
    heading: "Refund completed", intro: "Hello {{customer_name}}, your refund of {{amount}} for request {{reference}} has been confirmed by our payment provider. It may take a few working days to appear in your account.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Amount", c.amount], ["Refund reference", c.refund_reference]], cta: "request",
  },
  REFUND_FAILED: {
    label: "Refund failed", group: "Refund", subject: "We could not complete your refund for {{reference}}",
    heading: "Refund not completed", intro: "Hello {{customer_name}}, your refund of {{amount}} for request {{reference}} could not be completed. Our team has been notified and will retry; no action is needed from you.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Amount", c.amount]], cta: "request",
  },
  ADMIN_ORDER_PAID: {
    label: "Admin: new paid order", group: "Admin alerts", admin: true, subject: "New paid order {{order_number}}",
    heading: "New paid order", intro: "Order {{order_number}} from {{customer_name}} has been paid and confirmed.",
    items: true, details: (c) => [["Order", c.order_number], ["Total", c.total]], cta: "admin_order",
  },
  ADMIN_REQUEST_RECEIVED: {
    label: "Admin: new return/exchange request", group: "Admin alerts", admin: true, subject: "New {{request_type}} request {{reference}}",
    heading: "New request to review", intro: "{{customer_name}} submitted {{request_type}} request {{reference}} for order {{order_number}}.",
    items: true, details: (c) => [["Request", c.reference], ["Order", c.order_number]], cta: "admin_returns",
  },
  ADMIN_REFUND_FAILED: {
    label: "Admin: refund failed", group: "Admin alerts", admin: true, subject: "Refund failed for {{reference}}",
    heading: "Refund needs attention", intro: "A refund of {{amount}} for request {{reference}} (order {{order_number}}) failed or was not found at Razorpay. Review it in Returns & Exchanges.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Amount", c.amount]], cta: "admin_returns",
  },
};

function frontendBase() {
  return (env.frontendUrls[0] || "").replace(/\/+$/, "");
}

function ctaFor(kind, ctx) {
  const base = frontendBase();
  if (!base) return null;
  switch (kind) {
    case "order":
      return { label: "View your order", url: `${base}/account` };
    case "request":
      return { label: "View request", url: `${base}/account?section=returns` };
    case "shop":
      return { label: "Return to the store", url: base };
    case "admin_order":
      return { label: "Open orders", url: `${base}/admin/orders` };
    case "admin_returns":
      return { label: "Open returns & exchanges", url: `${base}/admin/returns-exchanges` };
    default:
      return null;
  }
}

function applyPlaceholders(text, vars) {
  return String(text).replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (match, name) =>
    Object.hasOwn(vars, name) && vars[name] != null ? String(vars[name]) : "",
  );
}

// Validates admin-supplied copy: plain text only, known placeholders only.
function validateCopy(text, { max }) {
  if (typeof text !== "string") return "Text is required.";
  if (text.length > max) return `Keep this under ${max} characters.`;
  if (/[<>]/.test(text)) return "HTML is not allowed.";
  if (/https?:\/\//i.test(text)) return "Links are not allowed in the editable text.";
  for (const match of text.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
    if (!ALLOWED_PLACEHOLDERS.includes(match[1])) return `Unknown placeholder {{${match[1]}}}.`;
  }
  if (/\{\{|\}\}/.test(text.replace(/\{\{\s*[a-z_]+\s*\}\}/g, ""))) return "Invalid placeholder syntax.";
  return null;
}

function itemRows(items = []) {
  return items
    .map(
      (item) => `<tr><td style="padding:8px 0;border-bottom:1px solid ${BRAND.line};font-size:14px;color:${BRAND.brown}">${escapeHtml(item.name)}${item.variant ? `<br><span style="color:${BRAND.muted};font-size:12px">${escapeHtml(item.variant)}</span>` : ""}</td><td align="right" style="padding:8px 0;border-bottom:1px solid ${BRAND.line};font-size:14px;color:${BRAND.brown};white-space:nowrap">× ${escapeHtml(item.quantity)}</td></tr>`,
    )
    .join("");
}

function render(key, ctx = {}, overrides = {}) {
  const def = TEMPLATES[key];
  if (!def) throw new Error(`Unknown email template ${key}.`);
  const requestWord = typeWord(ctx);
  const vars = {
    customer_name: ctx.customer_name || "there",
    order_number: ctx.order_number || "",
    reference: ctx.reference || "",
    store_name: STORE_NAME,
    request_type: requestWord,
    amount: ctx.amount || "",
    replacement_order_number: ctx.replacement_order_number || "",
  };
  const subject = applyPlaceholders(overrides.subject || def.subject, vars);
  const intro = applyPlaceholders(overrides.intro || def.intro, vars);
  const rows = (def.details ? def.details({ ...ctx, request_type_label: isReturn(ctx) ? "Return" : "Exchange" }) : []).filter(
    ([, value]) => value !== undefined && value !== null && value !== "",
  );
  const cta = def.cta ? ctaFor(def.cta, ctx) : null;
  const logo = frontendBase() ? `${frontendBase()}/logo/sgs-logo.png` : "";

  const detailHtml = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 0;font-size:12px;letter-spacing:.08em;color:${BRAND.muted};text-transform:uppercase">${escapeHtml(label)}</td><td align="right" style="padding:6px 0;font-size:14px;color:${BRAND.brown}">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  const noteHtml =
    def.note && ctx.note
      ? `<p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:${BRAND.brown}">${escapeHtml(ctx.note)}</p>`
      : "";
  const itemsHtml = def.items && ctx.items?.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px">${itemRows(ctx.items)}</table>`
    : "";
  const buttonHtml = cta
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:28px 0 4px"><tr><td style="background:${BRAND.brown};border-radius:2px"><a href="${escapeHtml(cta.url)}" style="display:inline-block;padding:14px 28px;font-size:12px;font-weight:bold;letter-spacing:.16em;text-transform:uppercase;color:${BRAND.ivory};text-decoration:none">${escapeHtml(cta.label)}</a></td></tr></table>`
    : "";

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:${BRAND.ivory};font-family:Georgia,'Times New Roman',serif;color:${BRAND.brown}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.ivory}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${BRAND.card};border:1px solid ${BRAND.line};border-top:3px solid ${BRAND.gold}">
<tr><td align="center" style="padding:28px 24px 8px">${logo ? `<img src="${escapeHtml(logo)}" alt="${STORE_NAME}" width="160" style="display:block;max-width:160px;height:auto;border:0">` : `<span style="font-size:20px;letter-spacing:.2em">${STORE_NAME.toUpperCase()}</span>`}</td></tr>
<tr><td style="padding:16px 32px 32px">
<h1 style="margin:8px 0 12px;font-size:26px;line-height:1.2;font-weight:normal;color:${BRAND.brown}">${escapeHtml(def.heading)}</h1>
<p style="margin:0;font-size:15px;line-height:1.7;color:${BRAND.brown};font-family:Arial,Helvetica,sans-serif">${escapeHtml(intro)}</p>
${noteHtml}
${rows.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border-top:1px solid ${BRAND.line};font-family:Arial,Helvetica,sans-serif">${detailHtml}</table>` : ""}
<div style="font-family:Arial,Helvetica,sans-serif">${itemsHtml}</div>
<div style="font-family:Arial,Helvetica,sans-serif">${buttonHtml}</div>
</td></tr>
<tr><td style="padding:20px 32px;background:${BRAND.ivory};border-top:1px solid ${BRAND.line};font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.7;color:${BRAND.muted}" align="center">
${STORE_NAME}<br>Questions? Email <a href="mailto:${escapeHtml(env.storeSupportEmail)}" style="color:${BRAND.gold}">${escapeHtml(env.storeSupportEmail)}</a> or call ${escapeHtml(env.storeSupportPhone)}.
</td></tr></table></td></tr></table></body></html>`;

  const textLines = [def.heading.toUpperCase(), "", intro];
  if (def.note && ctx.note) textLines.push("", ctx.note);
  if (rows.length) textLines.push("", ...rows.map(([l, v]) => `${l}: ${v}`));
  if (def.items && ctx.items?.length) {
    textLines.push("", ...ctx.items.map((i) => `- ${i.name}${i.variant ? ` (${i.variant})` : ""} x ${i.quantity}`));
  }
  if (cta) textLines.push("", `${cta.label}: ${cta.url}`);
  textLines.push("", STORE_NAME, `Questions? ${env.storeSupportEmail} / ${env.storeSupportPhone}`);
  return { subject, html, text: textLines.join("\n") };
}

const SAMPLE_CONTEXT = {
  customer_name: "Sample Customer",
  order_number: "SGS-100000",
  order_date: "1 Jan 2027",
  total: "₹1,000.00",
  payment_method: "Online payment",
  reference: "SGS-RET-100000",
  request_type: "RETURN",
  amount: "₹500.00",
  carrier_label: "Delhivery Surface",
  tracking_number: "SAMPLE0000",
  replacement_order_number: "SGS-100001",
  refund_reference: "rfnd_sample",
  instructions: "Keep the item in its original packaging.",
  rejection_reason: "Sample reason",
  note: "Sample message from the store.",
  items: [{ name: "Sample Product", variant: "Size M", quantity: 1 }],
};

module.exports = {
  TEMPLATES,
  ALLOWED_PLACEHOLDERS,
  SAMPLE_CONTEXT,
  render,
  validateCopy,
  escapeHtml,
};
