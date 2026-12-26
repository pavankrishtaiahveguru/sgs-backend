// Fixed transactional email templates. Subjects and copy live here, in code,
// and nothing in the database or the admin panel can change them. The only
// dynamic parts are values loaded by the notification service from trusted
// backend data; every one is HTML-escaped and empty values are omitted, never
// printed as "undefined"/"null"/blank labels.
const { env } = require("../config/env");

const BRAND = {
  ivory: "#FCF8F2",
  card: "#FFFFFF",
  brown: "#21130D",
  muted: "#6B5A4E",
  gold: "#C99524",
  goldSoft: "#FBF3DF",
  line: "#E5D8C8",
};

const STORE_NAME = "Shringar General Store";
const SANS = "Arial,Helvetica,sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";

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
const present = (value) => value !== undefined && value !== null && String(value).trim() !== "";

// key -> fixed definition. Customer templates go to the order's customer; `admin: true`
// templates go to ADMIN_NOTIFICATION_EMAIL. `important` shows the store's own
// customer-visible note/instructions (never internal notes) in a highlighted block.
const TEMPLATES = {
  ORDER_PLACED: {
    label: "Order placed", group: "Order", subject: "We've received your order {{order_number}}",
    heading: "Order received", intro: "Thank you. We have received your order {{order_number}}.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total], ["Payment", c.payment_method], ["Order status", "Received"]], cta: "order",
  },
  ORDER_CONFIRMED: {
    label: "Order confirmed", group: "Order", subject: "Your order {{order_number}} is confirmed",
    heading: "Order confirmed", intro: "Thank you. Your order {{order_number}} is confirmed and will be prepared soon.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total], ["Payment", c.payment_method]], cta: "order",
  },
  ORDER_PROCESSING: {
    label: "Order processing", group: "Order", subject: "We're preparing your order {{order_number}}",
    heading: "Preparing your order", intro: "We have started preparing order {{order_number}}.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total]], cta: "order",
  },
  ORDER_CANCELLED: {
    label: "Order cancelled", group: "Order", subject: "Your order {{order_number}} was cancelled",
    heading: "Order cancelled", intro: "Order {{order_number}} has been cancelled.",
    items: true, details: (c) => [["Order date", c.order_date], ["Total", c.total]], cta: "order",
  },
  PAYMENT_SUCCESSFUL: {
    label: "Payment successful", group: "Payment", subject: "Payment received for order {{order_number}}",
    heading: "Payment received", intro: "We have received your payment for order {{order_number}}.",
    items: false, details: (c) => [["Order", c.order_number], ["Amount paid", c.total], ["Payment method", c.payment_method], ["Payment status", "Paid"]], cta: "order",
  },
  PAYMENT_FAILED: {
    label: "Payment failed", group: "Payment", subject: "Payment for order {{order_number}} was not completed",
    heading: "Payment unsuccessful", intro: "Your payment for order {{order_number}} could not be completed. No order will be shipped until payment succeeds.",
    items: false, details: (c) => [["Order", c.order_number], ["Amount", c.total], ["Payment status", "Not completed"]], cta: "shop",
  },
  ORDER_SHIPPED: {
    label: "Order shipped", group: "Delivery", subject: "Your order {{order_number}} has been shipped",
    heading: "On its way", intro: "Order {{order_number}} has been handed over for delivery.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  ORDER_OUT_FOR_DELIVERY: {
    label: "Out for delivery", group: "Delivery", subject: "Order {{order_number}} is out for delivery",
    heading: "Out for delivery", intro: "Order {{order_number}} is out for delivery today.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  ORDER_DELIVERED: {
    label: "Order delivered", group: "Delivery", subject: "Order {{order_number}} was delivered",
    heading: "Delivered", intro: "Order {{order_number}} has been delivered. We hope you love it.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label]], cta: "order",
  },
  DELIVERY_FAILED: {
    label: "Delivery attempt failed", group: "Delivery", subject: "Delivery attempt for order {{order_number}} was unsuccessful",
    heading: "Delivery not completed", intro: "The delivery partner could not complete delivery of order {{order_number}}. The delivery may be attempted again.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  RETURNING_TO_ORIGIN: {
    label: "Returning to origin", group: "Delivery", subject: "Order {{order_number}} is being returned to the store",
    heading: "Shipment returning to us", intro: "The delivery partner is returning order {{order_number}} to the store. Please contact us if you would like to arrange redelivery.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "order",
  },
  RETURNED_TO_ORIGIN: {
    label: "Returned to origin", group: "Delivery", subject: "Order {{order_number}} was returned to the store",
    heading: "Shipment returned to the store", intro: "Order {{order_number}} was returned to the store and was not delivered. Please contact us to arrange the next step.",
    items: false, details: (c) => [["Order", c.order_number], ["Delivery partner", c.carrier_label]], cta: "order",
  },
  REQUEST_RECEIVED: {
    label: "Return / exchange request received", group: "Return & Exchange", subject: (c) =>
      c.category === "WRONG_DAMAGED"
        ? "We received your report for order {{order_number}} ({{reference}})"
        : "We received your {{request_type}} request {{reference}}",
    heading: "Request received",
    intro: (c) =>
      c.category === "WRONG_DAMAGED"
        ? "We have received your report of a wrong, damaged or defective item for order {{order_number}} (request {{reference}}). Every report is reviewed and approved manually by our team; it is not approved automatically."
        : c.category === "EXCHANGE"
          ? "We have received your exchange request {{reference}} for order {{order_number}}. It is pending approval by our team."
          : "We have received your return request {{reference}} for order {{order_number}}. It is pending approval and our team aims to review it within 24 hours.",
    items: true,
    details: (c) => [
      ["Request", c.reference], ["Category", c.category_label], ["Issue", c.issue_label], ["Order", c.order_number],
      ["Submitted", c.submitted_at_text], ["Status", "Pending approval"],
    ],
    cta: "request",
  },
  REQUEST_APPROVED: {
    label: "Request approved", group: "Return & Exchange", subject: "Your {{request_type}} request {{reference}} is approved",
    heading: "Request approved",
    intro: (c) =>
      c.category === "WRONG_DAMAGED"
        ? "Your report for order {{order_number}} (request {{reference}}) has been approved. Shringar General Store covers the applicable return transportation charges, and no return transport will be deducted from your refund. We will share the next steps for sending the item back."
        : c.category === "CUSTOMER_RETURN"
          ? "Your return request {{reference}} has been approved. We will share the next steps for sending the item back; your refund is processed after we receive and inspect it."
          : "Your {{request_type}} request {{reference}} has been approved. We will share the next steps for sending the item back.",
    items: true,
    details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Issue", c.issue_label], ["Approved on", c.decision_at_text], ...(c.breakdown_rows || [])],
    important: true, cta: "request",
  },
  REQUEST_REJECTED: {
    label: "Request rejected", group: "Return & Exchange", subject: "Update on your {{request_type}} request {{reference}}",
    heading: "Request not approved", intro: "We are unable to approve your {{request_type}} request {{reference}}.",
    items: false, details: (c) => [["Request", c.reference], ["Category", c.category_label], ["Order", c.order_number], ["Decided on", c.decision_at_text], ["Reason", c.rejection_reason]], cta: "request",
  },
  RETURN_PICKUP_ARRANGED: {
    label: "Return pickup arranged", group: "Return & Exchange", subject: "Pickup arranged for {{request_type}} request {{reference}}",
    heading: "Return pickup arranged", intro: "We have arranged the return of your item for request {{reference}}.",
    items: false, details: (c) => [["Request", c.reference], ["Courier", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "request",
  },
  RETURN_IN_TRANSIT: {
    label: "Return in transit", group: "Return & Exchange", subject: "Your returned item for {{reference}} is on its way to us",
    heading: "Return in transit", intro: "Your item for request {{reference}} is on its way back to the store.",
    items: false, details: (c) => [["Request", c.reference], ["Tracking number", c.tracking_number]], cta: "request",
  },
  RETURN_PICKUP_FAILED: {
    label: "Return pickup failed", group: "Return & Exchange", subject: "We could not collect your item for request {{reference}}",
    heading: "Pickup not completed", intro: "The pickup for request {{reference}} could not be completed. We will arrange it again; please contact us if you need to change the pickup details.",
    items: false, details: (c) => [["Request", c.reference]], cta: "request",
  },
  RETURN_RECEIVED: {
    label: "Return received", group: "Return & Exchange", subject: "We received your item for request {{reference}}",
    heading: "Item received", intro: "We have received the item for request {{reference}}. It will now be inspected.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number]], cta: "request",
  },
  INSPECTION_APPROVED: {
    label: "Inspection approved", group: "Return & Exchange", subject: "Inspection approved for request {{reference}}",
    heading: "Inspection approved", intro: "The inspection for request {{reference}} is approved. We will now continue with your {{request_type}}.",
    items: false, details: (c) => [["Request", c.reference], ["Next step", c.request_type === "EXCHANGE" ? "Replacement being prepared" : "Refund review"]], cta: "request",
  },
  INSPECTION_REJECTED: {
    label: "Inspection rejected", group: "Return & Exchange", subject: "Inspection result for request {{reference}}",
    heading: "Inspection not approved", intro: "The returned item for request {{reference}} did not pass inspection. Please contact us for details.",
    items: false, details: (c) => [["Request", c.reference]], cta: "request",
  },
  EXCHANGE_REPLACEMENT_PROCESSING: {
    label: "Replacement processing", group: "Return & Exchange", subject: "Your replacement for {{reference}} is being prepared",
    heading: "Replacement being prepared", intro: "We are preparing the same item as a replacement for exchange {{reference}}. This is an exchange: you will not be charged again.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number]], cta: "request",
  },
  REPLACEMENT_SHIPPED: {
    label: "Replacement shipped", group: "Return & Exchange", subject: "Your replacement for {{reference}} has been shipped",
    heading: "Replacement shipped", intro: "Your replacement for exchange {{reference}} is on its way. This is an exchange, not a new purchase; there is no extra charge.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number], ["Delivery partner", c.carrier_label], ["Tracking number", c.tracking_number]], cta: "request",
  },
  REPLACEMENT_OUT_FOR_DELIVERY: {
    label: "Replacement out for delivery", group: "Return & Exchange", subject: "Your replacement for {{reference}} is out for delivery",
    heading: "Replacement out for delivery", intro: "Your replacement for exchange {{reference}} is out for delivery today. There is no extra charge for this exchange.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number], ["Tracking number", c.tracking_number]], cta: "request",
  },
  REPLACEMENT_DELIVERED: {
    label: "Replacement delivered", group: "Return & Exchange", subject: "Your replacement for {{reference}} was delivered",
    heading: "Replacement delivered", intro: "Your replacement for exchange {{reference}} has been delivered.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number]], cta: "request",
  },
  REPLACEMENT_DELIVERY_FAILED: {
    label: "Replacement delivery failed", group: "Return & Exchange", subject: "Delivery of your replacement for {{reference}} was unsuccessful",
    heading: "Replacement delivery not completed", intro: "The delivery of your replacement for exchange {{reference}} could not be completed. It may be attempted again.",
    items: false, details: (c) => [["Exchange", c.reference], ["Replacement order", c.replacement_order_number], ["Tracking number", c.tracking_number]], cta: "request",
  },
  EXCHANGE_REPLACEMENT_DISPATCH_FAILED: {
    label: "Replacement dispatch failed", group: "Return & Exchange", subject: "Delay with the replacement for {{reference}}",
    heading: "Replacement delayed", intro: "There was a problem dispatching your replacement for exchange {{reference}}. We are working on it and will update you.",
    items: false, details: (c) => [["Exchange", c.reference]], cta: "request",
  },
  EXCHANGE_COMPLETED: {
    label: "Exchange completed", group: "Return & Exchange", subject: "Your exchange {{reference}} is complete",
    heading: "Exchange completed", intro: "Your replacement has been delivered and exchange {{reference}} is complete. Thank you for your patience.",
    items: false, details: (c) => [["Exchange", c.reference], ["Order", c.order_number]], cta: "request",
  },
  REFUND_PROCESSING: {
    label: "Refund processing", group: "Refund", subject: "Your refund for request {{reference}} is being processed",
    heading: "Refund processing", intro: "We have started a refund of {{amount}} for request {{reference}}. We will email you again when the payment provider confirms it is complete.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Amount", c.amount], ["Refund reference", c.refund_reference], ["Status", "Processing"]], cta: "request",
  },
  REFUND_COMPLETED: {
    label: "Refund completed", group: "Refund", subject: "Your refund of {{amount}} is complete",
    heading: "Refund completed", intro: "Your refund of {{amount}} for request {{reference}} has been confirmed by our payment provider. It may take a few working days to appear in your account.",
    items: false, details: (c) => [["Request", c.reference], ["Order", c.order_number], ["Amount", c.amount], ["Refund reference", c.refund_reference]], cta: "request",
  },
  REFUND_FAILED: {
    label: "Refund failed", group: "Refund", subject: "We could not complete your refund for {{reference}}",
    heading: "Refund not completed", intro: "Your refund of {{amount}} for request {{reference}} could not be completed. Our team has been notified and will retry; no action is needed from you.",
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ctaFor(kind, ctx = {}) {
  const base = frontendBase();
  if (!base) return null;
  switch (kind) {
    case "order":
      // Opens that one order's tracking page. The id is only an address: the page
      // shows nothing until the visitor is signed in as the owner or enters a code
      // sent to the email on the order.
      return {
        label: "View your order",
        url: UUID.test(ctx.order_id || "")
          ? `${base}/track-order/${ctx.order_id}${ctx.order_number ? `?order=${encodeURIComponent(ctx.order_number)}` : ""}`
          : `${base}/track-order`,
      };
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

// Fills {{name}} from trusted values only; unknown or empty names become "" and
// the leftover spacing/punctuation is tidied so copy never reads "order  ,".
function applyPlaceholders(text, vars) {
  return String(text)
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (match, name) =>
      Object.hasOwn(vars, name) && vars[name] != null ? String(vars[name]) : "",
    )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

/* ------------------------- reusable layout components ----------------------- */

function headerBlock() {
  const base = frontendBase();
  // The logo is served from the storefront's own public folder (/logo/sgs-logo.png);
  // without a configured storefront URL a text header is used instead.
  const brand = base
    ? `<img src="${escapeHtml(`${base}/logo/sgs-logo.png`)}" alt="${STORE_NAME}" width="160" style="display:block;margin:0 auto;max-width:160px;height:auto;border:0">`
    : `<span style="font-family:${SERIF};font-size:20px;letter-spacing:.2em;color:${BRAND.brown}">${STORE_NAME.toUpperCase()}</span>`;
  return `<tr><td align="center" style="padding:28px 24px 8px">${brand}</td></tr>`;
}

function greetingBlock(name) {
  return `<p style="margin:0 0 12px;font-size:15px;line-height:1.7;color:${BRAND.brown};font-family:${SANS}">${escapeHtml(name)}</p>`;
}

function messageBlock(heading, message) {
  return `<h1 style="margin:8px 0 12px;font-size:26px;line-height:1.25;font-weight:normal;font-family:${SERIF};color:${BRAND.brown}">${escapeHtml(heading)}</h1>
<p style="margin:0;font-size:15px;line-height:1.7;color:${BRAND.brown};font-family:${SANS}">${escapeHtml(message)}</p>`;
}

function infoTable(rows) {
  if (!rows.length) return "";
  const body = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:7px 12px 7px 0;font-size:12px;letter-spacing:.08em;color:${BRAND.muted};text-transform:uppercase;vertical-align:top">${escapeHtml(label)}</td><td align="right" style="padding:7px 0;font-size:14px;color:${BRAND.brown};vertical-align:top">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border-top:1px solid ${BRAND.line};font-family:${SANS}">${body}</table>`;
}

function itemsTable(items = []) {
  const rows = items
    .filter((item) => present(item?.name))
    .map(
      (item) =>
        `<tr><td style="padding:8px 0;border-bottom:1px solid ${BRAND.line};font-size:14px;color:${BRAND.brown}">${escapeHtml(item.name)}${present(item.variant) ? `<br><span style="color:${BRAND.muted};font-size:12px">${escapeHtml(item.variant)}</span>` : ""}</td><td align="right" style="padding:8px 0;border-bottom:1px solid ${BRAND.line};font-size:14px;color:${BRAND.brown};white-space:nowrap">&times; ${escapeHtml(item.quantity ?? 1)}</td></tr>`,
    )
    .join("");
  return rows
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;font-family:${SANS}">${rows}</table>`
    : "";
}

function importantBlock(lines) {
  if (!lines.length) return "";
  const body = lines
    .map((line) => `<p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:${BRAND.brown}">${escapeHtml(line)}</p>`)
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px"><tr><td style="padding:12px 16px;background:${BRAND.goldSoft};border-left:3px solid ${BRAND.gold};font-family:${SANS}"><p style="margin:0 0 6px;font-size:11px;font-weight:bold;letter-spacing:.14em;color:${BRAND.muted};text-transform:uppercase">Important</p>${body}</td></tr></table>`;
}

function buttonBlock(cta) {
  if (!cta) return "";
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:28px 0 4px"><tr><td style="background:${BRAND.brown};border-radius:2px"><a href="${escapeHtml(cta.url)}" style="display:inline-block;padding:14px 28px;font-size:12px;font-weight:bold;letter-spacing:.16em;text-transform:uppercase;color:${BRAND.ivory};text-decoration:none;font-family:${SANS}">${escapeHtml(cta.label)}</a></td></tr></table>`;
}

function supportContacts() {
  return {
    email: present(env.storeSupportEmail) ? String(env.storeSupportEmail).trim() : null,
    phone: present(env.storeSupportPhone) ? String(env.storeSupportPhone).trim() : null,
  };
}

function supportBlock() {
  const { email, phone } = supportContacts();
  if (!email && !phone) return "";
  const parts = [];
  if (email) parts.push(`email <a href="mailto:${escapeHtml(email)}" style="color:${BRAND.gold}">${escapeHtml(email)}</a>`);
  if (phone) parts.push(`call ${escapeHtml(phone)}`);
  return `<p style="margin:24px 0 0;font-size:13px;line-height:1.7;color:${BRAND.muted};font-family:${SANS}">Need help? You can ${parts.join(" or ")}.</p>`;
}

function footerBlock() {
  return `<tr><td align="center" style="padding:18px 32px;background:${BRAND.ivory};border-top:1px solid ${BRAND.line};font-family:${SANS};font-size:12px;line-height:1.7;color:${BRAND.muted}">${STORE_NAME}<br>This is an automated message about your order or request.</td></tr>`;
}

function layout({ subject, body }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:${BRAND.ivory};font-family:${SANS};color:${BRAND.brown}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.ivory}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${BRAND.card};border:1px solid ${BRAND.line};border-top:3px solid ${BRAND.gold}">
${headerBlock()}
<tr><td style="padding:16px 32px 32px">
${body}
</td></tr>
${footerBlock()}
</table></td></tr></table></body></html>`;
}

/* --------------------------------- renderer --------------------------------- */

// render(key, context) -> { subject, html, text }. Copy always comes from
// TEMPLATES; the context only supplies values.
function render(key, ctx = {}) {
  const def = TEMPLATES[key];
  if (!def) throw new Error(`Unknown email template ${key}.`);
  const vars = {
    customer_name: present(ctx.customer_name) ? ctx.customer_name : "",
    order_number: ctx.order_number || "",
    reference: ctx.reference || "",
    store_name: STORE_NAME,
    request_type: typeWord(ctx),
    amount: ctx.amount || "",
    replacement_order_number: ctx.replacement_order_number || "",
  };
  const subject = applyPlaceholders(typeof def.subject === "function" ? def.subject(ctx) : def.subject, vars);
  const message = applyPlaceholders(typeof def.intro === "function" ? def.intro(ctx) : def.intro, vars);
  const greeting = def.admin
    ? "Hello,"
    : present(ctx.customer_name)
      ? `Dear ${ctx.customer_name},`
      : "Hello,";
  const rows = (def.details ? def.details({ ...ctx, request_type_label: isReturn(ctx) ? "Return" : "Exchange" }) : []).filter(
    ([, value]) => present(value),
  );
  const important = def.important
    ? [ctx.note, ctx.instructions].filter(present)
    : [ctx.instructions].filter(present);
  const items = def.items && Array.isArray(ctx.items) ? ctx.items.filter((i) => present(i?.name)) : [];
  const cta = def.cta ? ctaFor(def.cta, ctx) : null;

  const html = layout({
    subject,
    body: [
      greetingBlock(greeting),
      messageBlock(def.heading, message),
      infoTable(rows),
      itemsTable(items),
      importantBlock(important),
      buttonBlock(cta),
      supportBlock(),
    ].join("\n"),
  });

  const text = [greeting, "", def.heading.toUpperCase(), message];
  if (rows.length) text.push("", ...rows.map(([label, value]) => `${label}: ${value}`));
  if (items.length) {
    text.push("", ...items.map((i) => `- ${i.name}${present(i.variant) ? ` (${i.variant})` : ""} x ${i.quantity ?? 1}`));
  }
  if (important.length) text.push("", "IMPORTANT", ...important);
  if (cta) text.push("", `${cta.label}: ${cta.url}`);
  const { email, phone } = supportContacts();
  if (email || phone) {
    text.push("", `Need help? You can ${[email && `email ${email}`, phone && `call ${phone}`].filter(Boolean).join(" or ")}.`);
  }
  text.push("", STORE_NAME);
  return { subject, html, text: text.join("\n") };
}

// Sample values used only by tests and tooling to exercise every template.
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
  STORE_NAME,
  TEMPLATES,
  SAMPLE_CONTEXT,
  render,
  escapeHtml,
};
