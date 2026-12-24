// Unit tests for the fixed transactional email templates and the removal of the
// admin email-management surface. No database, network or real email.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { env } = require("../src/config/env");
const templates = require("../src/services/emailTemplates");
const notificationService = require("../src/services/notificationService");

if (!env.jwtSecret) env.jwtSecret = "unit-test-only-jwt-secret-not-for-production";

const CUSTOMER_EVENTS = [
  "ORDER_PLACED", "ORDER_CONFIRMED", "ORDER_PROCESSING", "ORDER_CANCELLED",
  "PAYMENT_SUCCESSFUL", "PAYMENT_FAILED",
  "ORDER_SHIPPED", "ORDER_OUT_FOR_DELIVERY", "ORDER_DELIVERED", "DELIVERY_FAILED",
  "RETURNING_TO_ORIGIN", "RETURNED_TO_ORIGIN",
  "REQUEST_RECEIVED", "REQUEST_APPROVED", "REQUEST_REJECTED", "RETURN_PICKUP_ARRANGED",
  "RETURN_PICKUP_FAILED", "RETURN_IN_TRANSIT", "RETURN_RECEIVED", "INSPECTION_APPROVED",
  "INSPECTION_REJECTED",
  "EXCHANGE_REPLACEMENT_PROCESSING", "EXCHANGE_REPLACEMENT_DISPATCH_FAILED", "EXCHANGE_COMPLETED",
  "REPLACEMENT_SHIPPED", "REPLACEMENT_OUT_FOR_DELIVERY", "REPLACEMENT_DELIVERED", "REPLACEMENT_DELIVERY_FAILED",
  "REFUND_PROCESSING", "REFUND_COMPLETED", "REFUND_FAILED",
];
const ADMIN_EVENTS = ["ADMIN_ORDER_PAID", "ADMIN_REQUEST_RECEIVED", "ADMIN_REFUND_FAILED"];

test("every notification event has a fixed template, and none was dropped or added", () => {
  assert.deepEqual(Object.keys(templates.TEMPLATES).sort(), [...CUSTOMER_EVENTS, ...ADMIN_EVENTS].sort());
  for (const key of ADMIN_EVENTS) assert.equal(templates.TEMPLATES[key].admin, true, key);
  for (const key of CUSTOMER_EVENTS) assert.notEqual(templates.TEMPLATES[key].admin, true, key);
});

test("every template renders a subject, HTML and a plaintext fallback with no broken values", () => {
  for (const key of Object.keys(templates.TEMPLATES)) {
    const out = templates.render(key, templates.SAMPLE_CONTEXT);
    assert.ok(out.subject.length > 5, key);
    assert.ok(out.html.startsWith("<!doctype html>") && out.html.includes("<table"), key);
    assert.ok(out.text.length > 40, key);
    assert.equal(/\{\{|undefined|null|NaN/.test(out.subject + out.html + out.text), false, key);
    assert.equal(/<script|<link|javascript:/i.test(out.html), false, key);
  }
});

test("template copy is fixed: render takes no overrides and exposes no editing helpers", () => {
  const first = templates.render("ORDER_SHIPPED", templates.SAMPLE_CONTEXT);
  const second = templates.render("ORDER_SHIPPED", templates.SAMPLE_CONTEXT, { subject: "Hacked", intro: "Hacked" });
  assert.deepEqual(second, first);
  assert.equal("validateCopy" in templates, false);
  assert.equal("ALLOWED_PLACEHOLDERS" in templates, false);
  // Context cannot inject subject or message copy either.
  const injected = templates.render("ORDER_SHIPPED", { ...templates.SAMPLE_CONTEXT, subject: "Hacked", intro: "Hacked", heading: "Hacked" });
  assert.equal(injected.subject, first.subject);
  assert.equal(injected.html.includes("Hacked"), false);
});

test("dynamic values render and the required details appear", () => {
  const out = templates.render("ORDER_SHIPPED", {
    customer_name: "Asha", order_number: "SGS-42", carrier_label: "Delhivery Surface", tracking_number: "AWB123",
  });
  assert.equal(out.subject, "Your order SGS-42 has been shipped");
  assert.match(out.text, /^Dear Asha,/);
  for (const needle of ["SGS-42", "Delhivery Surface", "AWB123"]) {
    assert.ok(out.html.includes(needle) && out.text.includes(needle), needle);
  }
  const refund = templates.render("REFUND_COMPLETED", {
    customer_name: "Asha", reference: "SGS-RET-9", order_number: "SGS-42", amount: "₹500.00", refund_reference: "rfnd_1",
  });
  assert.ok(refund.subject.includes("₹500.00") && refund.html.includes("rfnd_1"));
  const replacement = templates.render("REPLACEMENT_SHIPPED", {
    customer_name: "Asha", reference: "SGS-EXC-1", request_type: "EXCHANGE", replacement_order_number: "SGS-43",
  });
  assert.ok(replacement.html.includes("SGS-43") && /no extra charge/.test(replacement.text));
});

test("missing optional values never produce undefined/null/blank labels or stray punctuation", () => {
  for (const key of Object.keys(templates.TEMPLATES)) {
    const out = templates.render(key, {});
    const all = `${out.subject}\n${out.html}\n${out.text}`;
    assert.equal(/undefined|null|NaN|\{\{/.test(all), false, key);
    assert.equal(/ [.,;:!?]/.test(out.subject), false, `${key}: ${out.subject}`);
    assert.equal(/^Hello,/.test(out.text), true, key);
    // a detail row is only printed when it has a value
    assert.equal(/^[A-Za-z ]+: *$/m.test(out.text), false, key);
    assert.equal(/<td[^>]*>\s*<\/td>/.test(out.html), false, key);
  }
  const noTracking = templates.render("ORDER_SHIPPED", { customer_name: "Asha", order_number: "SGS-42" });
  assert.equal(/Tracking number/i.test(noTracking.html + noTracking.text), false);
  const noItems = templates.render("ORDER_PLACED", { customer_name: "Asha", order_number: "SGS-42", items: [{ name: "" }, null] });
  assert.equal(/&times;/.test(noItems.html), false);
});

test("dynamic values are HTML-escaped everywhere they are used", () => {
  const evil = `<img src=x onerror=alert(1)>"'&`;
  const out = templates.render("REQUEST_REJECTED", {
    customer_name: evil, order_number: evil, reference: evil, request_type: "RETURN", rejection_reason: evil, note: evil, instructions: evil,
    items: [{ name: evil, variant: evil, quantity: evil }],
  });
  assert.equal(out.html.includes("<img src=x"), false);
  assert.equal(out.html.includes("onerror=alert(1)>"), false);
  assert.ok(out.html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  const approved = templates.render("RETURN_PICKUP_ARRANGED", { reference: "R1", instructions: evil });
  assert.equal(approved.html.includes("<img src=x"), false);
  assert.ok(approved.html.includes("&lt;img src=x"));
});

test("support details come from configuration and are omitted when absent", () => {
  const original = { email: env.storeSupportEmail, phone: env.storeSupportPhone };
  try {
    env.storeSupportEmail = "help@example.test";
    env.storeSupportPhone = "+91 90000 00000";
    let out = templates.render("ORDER_PLACED", templates.SAMPLE_CONTEXT);
    assert.ok(out.html.includes("mailto:help@example.test") && out.text.includes("+91 90000 00000"));
    env.storeSupportEmail = "";
    env.storeSupportPhone = undefined;
    out = templates.render("ORDER_PLACED", templates.SAMPLE_CONTEXT);
    assert.equal(/Need help|mailto:/.test(out.html + out.text), false);
  } finally {
    env.storeSupportEmail = original.email;
    env.storeSupportPhone = original.phone;
  }
});

test("a text header is used when no storefront URL is configured", () => {
  const original = env.frontendUrls;
  try {
    env.frontendUrls = [];
    const out = templates.render("ORDER_PLACED", templates.SAMPLE_CONTEXT);
    assert.equal(/<img/.test(out.html), false);
    assert.ok(out.html.includes("SHRINGAR GENERAL STORE"));
    assert.equal(/https?:\/\//.test(out.text), false);
  } finally {
    env.frontendUrls = original;
  }
});

test("internal notes and private identifiers are not part of any template", () => {
  const out = templates.render("REQUEST_APPROVED", {
    reference: "R1", order_number: "SGS-1", note: "Visible note", admin_notes: "SECRET INTERNAL", id: "0b0b0b0b-0000-4000-8000-000000000000",
  });
  assert.ok(out.html.includes("Visible note"));
  assert.equal(/SECRET INTERNAL|0b0b0b0b/.test(out.html + out.text), false);
});

test("courier exception events still classify to the same templates", () => {
  const { classifyCourierException } = notificationService;
  assert.equal(classifyCourierException({ statusType: "UD", status: "Not Delivered", message: "" }), "DELIVERY_FAILED");
  assert.equal(classifyCourierException({ statusType: "RT", status: "In Transit", message: "" }), "RETURNING_TO_ORIGIN");
  assert.equal(classifyCourierException({ statusType: "DL", status: "RTO", message: "" }), "RETURNED_TO_ORIGIN");
});

test("the notification service exposes only the queue API, no admin editing or history API", () => {
  assert.deepEqual(Object.keys(notificationService).sort(), [
    "EXPIRY_RULES", "MAX_ATTEMPTS", "classifyCourierException", "enqueue", "kick", "onOrderStatus", "onPaymentFailed",
    "onReturnEvent", "onTrackingException", "processDue", "setAutoProcessForTests",
  ].sort());
});

test("OTP and transactional email share the one Resend delivery service", () => {
  const src = (file) => fs.readFileSync(path.join(__dirname, "../src", file), "utf8");
  assert.match(src("services/emailService.js"), /require\("\.\/emailTransport"\)/);
  assert.match(src("services/notificationService.js"), /require\("\.\/emailTransport"\)/);
});

test("without Resend configured nothing is claimed or sent (database stubbed, only the expiry sweep runs)", async () => {
  const transport = require("../src/services/emailTransport");
  const pool = require("../src/config/database");
  const saved = { key: env.resendApiKey, from: env.resendFromEmail, query: pool.query };
  const statements = [];
  try {
    env.resendApiKey = "";
    env.resendFromEmail = "";
    transport.setTransportForTests(null);
    pool.query = async (sql) => {
      statements.push(String(sql));
      return { rows: [], rowCount: 0 };
    };
    assert.equal(transport.status().configured, false);
    assert.deepEqual(await notificationService.processDue(), { processed: 0, accepted: 0, failed: 0, skipped: 0, expired: 0 });
    // The only statement is the expiry sweep: no row is claimed (PROCESSING) without a provider.
    assert.equal(statements.length, 1);
    assert.match(statements[0], /status='EXPIRED'/);
    assert.equal(/status='PROCESSING', attempts/.test(statements[0]), false);
  } finally {
    pool.query = saved.query;
    env.resendApiKey = saved.key;
    env.resendFromEmail = saved.from;
  }
});

let server;
let baseUrl;
before(async () => {
  server = require("../src/app").listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test("admin template/notification routes are gone; the worker endpoint stays secret-protected", async () => {
  const jwt = require("jsonwebtoken");
  const adminToken = jwt.sign({ id: "00000000-0000-4000-8000-000000000000", role: "admin" }, env.jwtSecret);
  const calls = [
    ["GET", "/api/admin/notifications/templates"],
    ["PUT", "/api/admin/notifications/templates/ORDER_SHIPPED"],
    ["POST", "/api/admin/notifications/templates/ORDER_SHIPPED/preview"],
    ["POST", "/api/admin/notifications/templates/ORDER_SHIPPED/test"],
    ["GET", "/api/admin/notifications"],
    ["POST", "/api/admin/notifications/process"],
    ["POST", "/api/admin/notifications/00000000-0000-4000-8000-000000000000/retry"],
  ];
  for (const [method, url] of calls) {
    for (const headers of [{}, { authorization: `Bearer ${adminToken}` }]) {
      const response = await fetch(baseUrl + url, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : "{}" });
      // Unauthenticated callers are stopped by the /api/admin auth layer; an
      // authenticated admin reaches no handler. Never a success response.
      assert.ok([401, 403, 404].includes(response.status), `${method} ${url} returned ${response.status}`);
    }
  }
  // A real admin session would reach no handler: nothing is mounted for these paths.
  const mounted = fs.readFileSync(path.join(__dirname, "../src/app.js"), "utf8");
  assert.equal(/admin\/notifications|adminNotificationRoutes/.test(mounted), false);
  assert.equal(fs.existsSync(path.join(__dirname, "../src/routes/adminNotificationRoutes.js")), false);
  // worker endpoint: rejects without the secret, in every configuration
  const original = env.notificationCronSecret;
  try {
    env.notificationCronSecret = undefined;
    assert.equal((await fetch(`${baseUrl}/api/internal/notifications/process`)).status, 401);
    env.notificationCronSecret = "s".repeat(40);
    assert.equal((await fetch(`${baseUrl}/api/internal/notifications/process`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/internal/notifications/process`, { method: "POST", headers: { "x-cron-secret": "wrong".repeat(8) } })).status, 401);
  } finally {
    env.notificationCronSecret = original;
  }
});
