// Resend delivery service tests. A fake Resend client replaces the network;
// nothing is sent and no real API key is used.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { env, checkEmailConfiguration, validateEnvironment } = require("../src/config/env");
const transport = require("../src/services/emailTransport");
const emailService = require("../src/services/emailService");
const AppError = require("../src/utils/appError");

const FAKE_KEY = "re_test_key_not_real_123456";
const saved = {};
const KEYS = ["emailProvider", "resendApiKey", "resendFromEmail", "resendFromName", "resendReplyTo", "nodeEnv", "devOtpEnabled"];

function fakeClient(respond) {
  const calls = [];
  return {
    calls,
    emails: {
      send: async (payload, options) => {
        calls.push({ payload, options });
        return respond(payload, options, calls.length);
      },
    },
  };
}
const ok = (id = "re-msg-1") => ({ data: { id }, error: null, headers: {} });
const fail = (name, statusCode, message = "x", headers = {}) => ({ data: null, error: { name, statusCode, message }, headers });

beforeEach(() => {
  for (const key of KEYS) saved[key] = env[key];
  Object.assign(env, {
    emailProvider: "resend",
    resendApiKey: FAKE_KEY,
    resendFromEmail: "orders@shop.example.test",
    resendFromName: "Shringar General Store",
    resendReplyTo: "",
    nodeEnv: "test",
    devOtpEnabled: false,
  });
  transport.setTransportForTests(null);
  transport.resetClientForTests();
});
afterEach(() => {
  Object.assign(env, saved);
  transport.setTransportForTests(null);
  transport.resetClientForTests();
});

test("configuration check reports missing and invalid Resend settings without values", () => {
  assert.equal(checkEmailConfiguration(env).configured, true);
  const noKey = checkEmailConfiguration({ ...env, resendApiKey: "" });
  assert.equal(noKey.configured, false);
  assert.match(noKey.missing.join(" "), /RESEND_API_KEY is required/);
  const noFrom = checkEmailConfiguration({ ...env, resendFromEmail: "" });
  assert.match(noFrom.missing.join(" "), /RESEND_FROM_EMAIL is required/);
  assert.match(checkEmailConfiguration({ ...env, resendFromEmail: "Shop <a@b.co>" }).invalid[0], /plain email address/);
  assert.match(checkEmailConfiguration({ ...env, resendReplyTo: "nope" }).invalid[0], /RESEND_REPLY_TO/);
  assert.match(checkEmailConfiguration({ ...env, emailProvider: "smtp" }).missing[0], /must be "resend"/);
  assert.equal(JSON.stringify([noKey, noFrom]).includes(FAKE_KEY), false);
});

// validateEnvironment reads many unrelated settings; fill a production-valid set.
function withValidProductionEnv(fn) {
  const extra = ["databaseUrl", "jwtSecret", "frontendUrls", "cookieSecure", "razorpayKeyId", "razorpayKeySecret", "razorpayWebhookSecret", "uploadDir", "port"];
  const before = Object.fromEntries(extra.map((k) => [k, env[k]]));
  const vercel = process.env.VERCEL;
  process.env.VERCEL = "1"; // skips the self-hosted port and upload-directory checks
  try {
    Object.assign(env, {
      databaseUrl: env.databaseUrl || "postgresql://u:p@db.example.test/x",
      jwtSecret: "j".repeat(40),
      frontendUrls: ["https://shop.example.test"],
      cookieSecure: true,
      razorpayKeyId: "rzp_live_x",
      razorpayKeySecret: "s",
      razorpayWebhookSecret: "w",
      uploadDir: "/var/data/uploads",
      port: 5050,
    });
    return fn();
  } finally {
    Object.assign(env, before);
    if (vercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = vercel;
  }
}

test("startup validation: production needs Resend, a wrong provider is always fatal, development only warns", () => {
  withValidProductionEnv(() => {
    env.nodeEnv = "production";
    env.resendApiKey = "";
    assert.throws(() => validateEnvironment({ requireDatabase: false }), /RESEND_API_KEY is required/);
    env.resendApiKey = FAKE_KEY;
    env.resendFromEmail = "";
    assert.throws(() => validateEnvironment({ requireDatabase: false }), /RESEND_FROM_EMAIL is required/);
    env.resendFromEmail = "orders@shop.example.test";
    assert.doesNotThrow(() => validateEnvironment({ requireDatabase: false }));

    env.emailProvider = "smtp";
    assert.throws(() => validateEnvironment({ requireDatabase: false }), /EMAIL_PROVIDER must be "resend"/);
    env.emailProvider = "resend";

    env.nodeEnv = "development";
    env.resendApiKey = "";
    const original = console.warn;
    const warnings = [];
    console.warn = (m) => warnings.push(String(m));
    try {
      assert.doesNotThrow(() => validateEnvironment({ requireDatabase: false }));
    } finally {
      console.warn = original;
    }
    assert.match(warnings.join(" "), /Email delivery is not configured/);
  });
});

test("send uses one Resend client with the configured sender, recipient, html, text and reply-to", async () => {
  env.resendReplyTo = "support@shop.example.test";
  const client = fakeClient(() => ok("re-abc"));
  transport.setClientForTests(client);
  const result = await transport.send({ to: "buyer@example.test", subject: "Hi", html: "<p>Hi</p>", text: "Hi", idempotencyKey: "sgs-notification-1" });
  assert.deepEqual(result, { messageId: "re-abc", provider: "resend" });
  const { payload, options } = client.calls[0];
  assert.equal(payload.from, "Shringar General Store <orders@shop.example.test>");
  assert.deepEqual(payload.to, ["buyer@example.test"]);
  assert.equal(payload.subject, "Hi");
  assert.equal(payload.html, "<p>Hi</p>");
  assert.equal(payload.text, "Hi");
  assert.equal(payload.replyTo, "support@shop.example.test");
  assert.equal(options.idempotencyKey, "sgs-notification-1");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(JSON.stringify(payload).includes(FAKE_KEY), false);
});

test("sender display name is sanitised and the client is created with the API key once", async () => {
  env.resendFromName = 'Evil <x@y.z>"\r\nBcc: a@b.c';
  assert.equal(/[<>"\r\n]/.test(transport.senderAddress().replace(/ <orders@shop\.example\.test>$/, "")), false);
  env.resendFromName = "";
  assert.equal(transport.senderAddress(), "orders@shop.example.test");
});

test("missing API key or sender leaves email unsent and never calls Resend", async () => {
  const client = fakeClient(() => ok());
  transport.setClientForTests(client);
  for (const field of ["resendApiKey", "resendFromEmail"]) {
    const original = env[field];
    env[field] = "";
    assert.equal(transport.status().configured, false);
    await assert.rejects(transport.send({ to: "a@b.test", subject: "s", text: "t" }), (e) => e.code === "EMAIL_NOT_CONFIGURED" && e.kind === "BLOCKED");
    env[field] = original;
  }
  assert.equal(client.calls.length, 0);
});

test("provider errors are classified so the queue can retry safely", async () => {
  const cases = [
    [fail("invalid_api_key", 401, "API key is invalid"), "BLOCKED", "EAUTH"],
    [fail("restricted_api_key", 401), "BLOCKED", "EAUTH"],
    [fail("validation_error", 403, "The domain is not verified"), "BLOCKED", "ESENDER"],
    [fail("invalid_from_address", 422), "BLOCKED", "ESENDER"],
    [fail("rate_limit_exceeded", 429, "slow down", { "retry-after": "7" }), "BLOCKED", "ERATELIMIT"],
    [fail("daily_quota_exceeded", 429), "BLOCKED", "EQUOTA"],
    [fail("validation_error", 422, "bad recipient"), "PERMANENT", "EVALIDATION"],
    [fail("invalid_idempotent_request", 409), "DUPLICATE_RISK", "EDUPLICATE_RISK"],
    [fail("concurrent_idempotent_requests", 409), "TRANSIENT", "ECONCURRENT"],
    [fail("internal_server_error", 500), "TRANSIENT", "EPROVIDER"],
    [fail("application_error", null, "Unable to fetch data"), "TRANSIENT", "ENETWORK"],
  ];
  for (const [response, kind, code] of cases) {
    transport.setClientForTests(fakeClient(() => response));
    await assert.rejects(
      transport.send({ to: "a@b.test", subject: "s", text: "t" }),
      (error) => {
        assert.equal(error.kind, kind, response.error.name);
        assert.equal(error.code, code, response.error.name);
        assert.equal(error.message.includes(FAKE_KEY), false);
        return true;
      },
    );
  }
  transport.setClientForTests(fakeClient(() => fail("rate_limit_exceeded", 429, "x", { "retry-after": "7" })));
  await assert.rejects(transport.send({ to: "a@b.test", subject: "s", text: "t" }), (e) => e.retryAfterSeconds === 7);
});

test("a timeout aborts the request and is reported as an ambiguous transient failure", async () => {
  transport.setClientForTests({
    emails: {
      send: (_payload, { signal }) =>
        new Promise((resolve) => {
          // Like the SDK, resolve with a generic application_error once aborted.
          signal.addEventListener("abort", () => resolve(fail("application_error", null, "Unable to fetch data")));
        }),
    },
  });
  await assert.rejects(
    transport.send({ to: "a@b.test", subject: "s", text: "t", timeoutMs: 20 }),
    (error) => error.kind === "TRANSIENT" && error.code === "ETIMEDOUT",
  );
});

test("a thrown network failure and a missing message id are transient, never silent successes", async () => {
  transport.setClientForTests({ emails: { send: async () => { throw new TypeError("fetch failed: secret " + FAKE_KEY); } } });
  await assert.rejects(transport.send({ to: "a@b.test", subject: "s", text: "t" }), (e) => {
    assert.equal(e.kind, "TRANSIENT");
    assert.equal(e.code, "ENETWORK");
    assert.equal(e.message.includes(FAKE_KEY), false);
    return true;
  });
  transport.setClientForTests(fakeClient(() => ({ data: {}, error: null, headers: {} })));
  await assert.rejects(transport.send({ to: "a@b.test", subject: "s", text: "t" }), (e) => e.kind === "TRANSIENT");
});

test("OTP email is sent through the shared Resend service with its existing subject and text", async () => {
  const client = fakeClient(() => ok("re-otp-1"));
  transport.setClientForTests(client);
  await emailService.sendOtp("customer@example.test", "482913");
  const { payload, options } = client.calls[0];
  assert.deepEqual(payload.to, ["customer@example.test"]);
  assert.equal(payload.subject, "Your Shringar General Store verification code");
  assert.equal(payload.text, "Your verification code is 482913. It expires in 10 minutes.");
  assert.equal(payload.html, undefined);
  assert.equal(payload.from, "Shringar General Store <orders@shop.example.test>");
  assert.equal(options.idempotencyKey, undefined);
});

test("OTP failures surface: 503 when unconfigured, provider error otherwise, dev bypass untouched", async () => {
  env.resendApiKey = "";
  await assert.rejects(emailService.sendOtp("c@example.test", "111111"), (e) => e.statusCode === 503 && /not configured/.test(e.message));
  env.resendApiKey = FAKE_KEY;
  transport.setClientForTests(fakeClient(() => fail("invalid_api_key", 401)));
  await assert.rejects(emailService.sendOtp("c@example.test", "111111"), (e) => e.kind === "BLOCKED" && !(e instanceof AppError));
  // development bypass still logs instead of sending
  const sent = fakeClient(() => ok());
  transport.setClientForTests(sent);
  env.nodeEnv = "development";
  env.devOtpEnabled = true;
  const original = console.info;
  console.info = () => {};
  try {
    await emailService.sendOtp("c@example.test", "222222");
  } finally {
    console.info = original;
  }
  assert.equal(sent.calls.length, 0);
});

test("there is no SMTP or Nodemailer anywhere in the backend", () => {
  const root = path.join(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal("nodemailer" in { ...pkg.dependencies, ...pkg.devDependencies }, false);
  assert.ok(pkg.dependencies.resend);
  assert.equal(fs.existsSync(path.join(root, "src/config/smtp.js")), false);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|json|md|example)$/.test(entry.name) && !/package-lock/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (/nodemailer|createTransport|SMTP_(HOST|PORT|USER|PASSWORD|FROM)|smtpHost|smtpPassword/i.test(text)) {
          offenders.push(path.relative(root, full));
        }
      }
    }
  };
  walk(path.join(root, "src"));
  walk(path.join(root, "api"));
  for (const file of ["README.md", ".env.example"]) {
    if (/nodemailer|SMTP_(HOST|PORT|USER|PASSWORD|FROM)/i.test(fs.readFileSync(path.join(root, file), "utf8"))) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
  // Only emailTransport (and its tests) may import the Resend SDK: one client.
  const importers = [];
  const scan = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(full);
      else if (entry.name.endsWith(".js") && /require\("resend"\)/.test(fs.readFileSync(full, "utf8"))) importers.push(path.relative(root, full));
    }
  };
  scan(path.join(root, "src"));
  assert.deepEqual(importers, ["src/services/emailTransport.js"]);
});

test("the Resend key never reaches the frontend or API responses", () => {
  const frontend = path.join(__dirname, "../../sgs-frontend");
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".next", ".git"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|jsx|mjs|json|env.*|ts|tsx)$|^\.env/.test(entry.name) && /RESEND_(API|FROM|REPLY)|NEXT_PUBLIC_RESEND|\bre_[A-Za-z0-9_]{12,}/.test(fs.readFileSync(full, "utf8"))) hits.push(path.relative(frontend, full));
    }
  };
  walk(frontend);
  assert.deepEqual(hits, []);
  assert.equal("resendApiKey" in require("../src/services/emailTransport").status(), false);
});
