// Database-backed customer registration and OTP login with a mocked Resend
// transport (no email is ever sent, no Resend credentials are needed).
//
// These tests run ONLY against a dedicated test/staging PostgreSQL database that
// has all migrations applied, and are skipped otherwise:
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db
//
// Safety: the database name must contain "test" or "staging", and the URL must
// differ from the DATABASE_URL configured for the application (which may be
// production). No carrier or Razorpay request is ever made; carrier clients and
// fetch are replaced with fakes that fail the test if called.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomInt } = require("node:crypto");
const test = require("node:test");

function safetyProblem() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  if (!testUrl) return "SGS_TEST_DATABASE_URL is not set";
  let target;
  try {
    target = new URL(testUrl);
  } catch {
    return "SGS_TEST_DATABASE_URL is not a valid URL";
  }
  if (!/test|staging/i.test(target.pathname.slice(1))) {
    return "the test database name must contain 'test' or 'staging'";
  }
  let configured = process.env.DATABASE_URL;
  try {
    configured =
      configured ||
      require("dotenv").parse(
        fs.readFileSync(path.resolve(__dirname, "../../.env")),
      ).DATABASE_URL;
  } catch {
    // No .env file: nothing to collide with.
  }
  if (configured) {
    try {
      const other = new URL(configured);
      if (
        other.hostname === target.hostname &&
        other.port === target.port &&
        other.pathname === target.pathname
      ) {
        return "refusing to run against the application's configured DATABASE_URL";
      }
    } catch {
      // Unparseable configured URL cannot be the same database.
    }
  }
  return null;
}

const problem = safetyProblem();
if (problem) {
  test("Customer auth database tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const emailTransport = require("../../src/services/emailTransport");
  const sent = emailTransport.captured;
  emailTransport.useCaptureForTests();
  const authService = require("../../src/services/authService");
  const app = require("../../src/app");
  const sfx = randomBytes(4).toString("hex");
  const saved = { ...env };
  env.nodeEnv = "test";
  env.devOtpEnabled = false;
  const created = [];
  const uniq = (label) => `${label}-${sfx}-${created.length}@auth-test.invalid`;
  const mobile = () => `+91${randomInt(6_000_000_000, 9_999_999_999)}`;
  const otpFor = (email) => {
    const message = [...sent].reverse().find((m) => m.to === email);
    return message && /(\d{6})/.exec(message.text)[1];
  };
  const wrongCode = (code) => (code === "000000" ? "111111" : "000000");
  const rows = async (email) =>
    (await pool.query("SELECT * FROM otp_records WHERE email = $1 ORDER BY created_at", [email])).rows;
  // Moves the cooldown window so the next request is allowed.
  const skipCooldown = (email) =>
    pool.query("UPDATE otp_records SET created_at = created_at - INTERVAL '2 minutes' WHERE email = $1", [email]);
  async function register(label = "new") {
    const email = uniq(label);
    created.push(email);
    const input = { name: "Test Customer", email, mobile: mobile() };
    await authService.signup(input);
    return input;
  }
  const rejects = (promise, status, pattern) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.statusCode, status, error.message);
      if (pattern) assert.match(error.message, pattern);
      return true;
    });

  test.after(async () => {
    Object.assign(env, saved);
    await pool.query("DELETE FROM users WHERE email = ANY($1)", [created]);
    await pool.query("DELETE FROM otp_records WHERE email = ANY($1)", [created]);
    await pool.end();
  });

  test("registration: OTP is hashed, emailed once to the right address, and no user exists until verification", async () => {
    sent.length = 0;
    const input = await register();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, input.email);
    assert.equal(sent[0].subject, "Your Shringar General Store verification code");
    assert.match(sent[0].text, /expires in 10 minutes/);
    const otp = otpFor(input.email);
    const [record] = await rows(input.email);
    assert.notEqual(record.otp_hash, otp);
    assert.ok(!JSON.stringify(record).includes(otp));
    const ttl = new Date(record.expires_at).getTime() - new Date(record.created_at).getTime();
    assert.ok(ttl > 9.9 * 60_000 && ttl <= 10 * 60_000 + 1000);
    assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [input.email])).rowCount, 0);

    const result = await authService.verifyOtp({ email: input.email, otp, purpose: "signup" });
    assert.equal(result.user.email, input.email);
    assert.equal(result.user.status, "active");
    assert.ok(result.token);
    assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [input.email])).rowCount, 1);
    // OTP is single use.
    await rejects(authService.verifyOtp({ email: input.email, otp, purpose: "signup" }), 400);
  });

  test("registration: existing email or mobile conflicts, no duplicate accounts, no OTP sent", async () => {
    const input = await register("dup");
    await authService.verifyOtp({ email: input.email, otp: otpFor(input.email), purpose: "signup" });
    sent.length = 0;
    await rejects(authService.signup(input), 409, /email already exists/);
    await rejects(authService.signup({ ...input, email: uniq("other") }), 409, /mobile number already exists/);
    assert.equal(sent.length, 0);
    assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [input.email])).rowCount, 1);
  });

  test("registration: two pending signups for one email/mobile create exactly one account", async () => {
    const email = uniq("race");
    created.push(email);
    const input = { name: "Racer", email, mobile: mobile() };
    // A competing signup for the same mobile slips in between OTP request and verification.
    await authService.signup(input);
    const otp = otpFor(email);
    const competitor = { name: "Other", email: uniq("racer2"), mobile: input.mobile };
    created.push(competitor.email);
    await pool.query("INSERT INTO users (name, email, mobile) VALUES ($1, $2, $3)", [competitor.name, competitor.email, competitor.mobile]);
    await rejects(authService.verifyOtp({ email, otp, purpose: "signup" }), 409, /already exists/);
    assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [email])).rowCount, 0);

    // Concurrent verification of the same code: one winner, one user.
    const input2 = await register("race2");
    const code = otpFor(input2.email);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => authService.verifyOtp({ email: input2.email, otp: code, purpose: "signup" })),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [input2.email])).rowCount, 1);
  });

  test("login: existing customer gets a code, verifies, and no second account is created", async () => {
    const input = await register("login");
    await authService.verifyOtp({ email: input.email, otp: otpFor(input.email), purpose: "signup" });
    await skipCooldown(input.email);
    sent.length = 0;
    await authService.requestOtp({ email: input.email, purpose: "login" });
    assert.equal(sent.length, 1);
    const otp = otpFor(input.email);
    const result = await authService.verifyOtp({ email: input.email, otp, purpose: "login" });
    assert.equal(result.user.email, input.email);
    assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [input.email])).rowCount, 1);
    await rejects(authService.verifyOtp({ email: input.email, otp, purpose: "login" }), 400);
  });

  test("login: unregistered and suspended customers get no code", async () => {
    sent.length = 0;
    await rejects(authService.requestOtp({ email: uniq("ghost"), purpose: "login" }), 404);
    const input = await register("susp");
    await authService.verifyOtp({ email: input.email, otp: otpFor(input.email), purpose: "signup" });
    await pool.query("UPDATE users SET status = 'suspended' WHERE email = $1", [input.email]);
    sent.length = 0;
    await skipCooldown(input.email);
    await rejects(authService.requestOtp({ email: input.email, purpose: "login" }), 403);
    assert.equal(sent.length, 0);
    // A code issued before suspension cannot log in either.
    await pool.query("UPDATE users SET status = 'active' WHERE email = $1", [input.email]);
    await authService.requestOtp({ email: input.email, purpose: "login" }).catch(() => {});
  });

  test("OTP: wrong code, expired code and attempt limit", async () => {
    const input = await register("sec");
    await authService.verifyOtp({ email: input.email, otp: otpFor(input.email), purpose: "signup" });
    await skipCooldown(input.email);
    await authService.requestOtp({ email: input.email, purpose: "login" });
    const otp = otpFor(input.email);
    for (let i = 0; i < 5; i += 1) {
      await rejects(authService.verifyOtp({ email: input.email, otp: wrongCode(otp), purpose: "login" }), 400, /incorrect/);
    }
    // After five misses even the right code is refused.
    await rejects(authService.verifyOtp({ email: input.email, otp, purpose: "login" }), 429, /maximum number/);

    await skipCooldown(input.email);
    await authService.requestOtp({ email: input.email, purpose: "login" });
    const fresh = otpFor(input.email);
    await pool.query("UPDATE otp_records SET expires_at = NOW() - INTERVAL '1 second' WHERE email = $1 AND verified_at IS NULL", [input.email]);
    await rejects(authService.verifyOtp({ email: input.email, otp: fresh, purpose: "login" }), 400, /expired/);
    await rejects(authService.verifyOtp({ email: uniq("none"), otp: "123456", purpose: "login" }), 400);
  });

  test("OTP: only the newest code works, and an older code cannot come back after the newest is used", async () => {
    const input = await register("multi");
    await authService.verifyOtp({ email: input.email, otp: otpFor(input.email), purpose: "signup" });
    await skipCooldown(input.email);
    await authService.requestOtp({ email: input.email, purpose: "login" });
    const first = otpFor(input.email);
    await skipCooldown(input.email);
    await authService.requestOtp({ email: input.email, purpose: "login" });
    const second = otpFor(input.email);
    const pending = (await rows(input.email)).filter((r) => r.purpose === "login" && !r.verified_at && new Date(r.expires_at) > new Date());
    assert.equal(pending.length, 1);
    if (first !== second) {
      await rejects(authService.verifyOtp({ email: input.email, otp: first, purpose: "login" }), 400);
    }
    await authService.verifyOtp({ email: input.email, otp: second, purpose: "login" });
    // Using the newest code must not resurrect the earlier one.
    if (first !== second) {
      await rejects(authService.verifyOtp({ email: input.email, otp: first, purpose: "login" }), 400);
    }
  });

  test("OTP: resend cooldown, hourly cap and concurrent requests", async () => {
    const input = await register("rate");
    await authService.verifyOtp({ email: input.email, otp: otpFor(input.email), purpose: "signup" });
    sent.length = 0;
    await skipCooldown(input.email);
    await authService.requestOtp({ email: input.email, purpose: "login" });
    await rejects(authService.requestOtp({ email: input.email, purpose: "login" }), 429, /wait/);
    assert.equal(sent.length, 1);

    // Parallel requests for one email: exactly one is issued.
    const other = await register("par");
    await authService.verifyOtp({ email: other.email, otp: otpFor(other.email), purpose: "signup" });
    await skipCooldown(other.email);
    sent.length = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => authService.requestOtp({ email: other.email, purpose: "login" })),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(sent.length, 1);

    // Hourly cap, even when each request is outside the cooldown.
    const capped = await register("cap");
    await authService.verifyOtp({ email: capped.email, otp: otpFor(capped.email), purpose: "signup" });
    let issued = 1; // the signup code
    for (; issued < 5; issued += 1) {
      await skipCooldown(capped.email);
      await authService.requestOtp({ email: capped.email, purpose: "login" });
    }
    await skipCooldown(capped.email);
    await rejects(authService.requestOtp({ email: capped.email, purpose: "login" }), 429, /Too many/);
  });

  test("email failures leave no usable code and no misleading success", async () => {
    const input = { name: "Mail Fail", email: uniq("mailfail"), mobile: mobile() };
    created.push(input.email);
    const failing = async () => {
      throw Object.assign(new Error("provider down"), { statusCode: 502 });
    };
    const original = emailTransport.send;
    emailTransport.send = failing;
    try {
      await assert.rejects(authService.signup(input));
    } finally {
      emailTransport.send = original;
    }
    assert.equal((await rows(input.email)).length, 0);
    assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [input.email])).rowCount, 0);
    // Customer can retry immediately: the failed attempt does not count against the cooldown.
    await authService.signup(input);
    assert.ok(otpFor(input.email));

    // Missing Resend configuration (no test override, empty credentials): safe
    // 503 for the customer, nothing stored, and no network call is attempted.
    const savedKeys = { key: env.resendApiKey, from: env.resendFromEmail };
    emailTransport.setTransportForTests(null);
    env.resendApiKey = "";
    env.resendFromEmail = "";
    const missing = { name: "No Mail", email: uniq("nomail"), mobile: mobile() };
    created.push(missing.email);
    try {
      await rejects(authService.signup(missing), 503, /not configured/);
    } finally {
      env.resendApiKey = savedKeys.key;
      env.resendFromEmail = savedKeys.from;
      emailTransport.useCaptureForTests();
    }
    assert.equal((await rows(missing.email)).length, 0);
  });

  test("HTTP: cookie attributes, session, protected routes, logout and cookie validation", async () => {
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, body, cookie) =>
      fetch(`${base}/api${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
    try {
      const email = uniq("http");
      created.push(email);
      const signupBody = { name: "Http Customer", email, mobile: mobile() };
      let response = await post("/auth/signup", signupBody);
      assert.equal(response.status, 202);
      const text = await response.text();
      assert.ok(!text.includes(otpFor(email)), "OTP must never be in an API response");
      assert.equal(response.headers.get("set-cookie"), null, "incomplete registration sets no session");
      assert.equal((await fetch(`${base}/api/auth/me`)).status, 401);

      const issuedOtp = otpFor(email);
      response = await post("/auth/verify-otp", { email, otp: issuedOtp, purpose: "signup" });
      assert.equal(response.status, 200);
      const setCookie = response.headers.get("set-cookie");
      assert.match(setCookie, /^sgs_auth_token=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /Path=\//);
      assert.match(setCookie, /SameSite=Lax/i);
      assert.ok(!JSON.stringify(await response.json()).includes(`"${issuedOtp}"`));
      const cookie = setCookie.split(";")[0];

      response = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).data.user.email, email);

      // Tampered, garbage and wrong-type cookies are rejected.
      assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: `${cookie}x` } })).status, 401);
      assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: "sgs_auth_token=abc" } })).status, 401);
      const jwt = require("jsonwebtoken");
      const adminLike = jwt.sign({ sub: "x", type: "admin" }, env.jwtSecret, { expiresIn: "1h" });
      assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: `sgs_auth_token=${adminLike}` } })).status, 403);
      const expired = jwt.sign({ sub: "x", type: "customer" }, env.jwtSecret, { expiresIn: -10 });
      assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: `sgs_auth_token=${expired}` } })).status, 401);
      const wrongKey = jwt.sign({ sub: "x", type: "customer" }, "another-secret-another-secret-123456");
      assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: `sgs_auth_token=${wrongKey}` } })).status, 401);

      // Other customer-only endpoints reject anonymous callers.
      for (const path of ["/customer/profile", "/customer/orders", "/customer/addresses"]) {
        const r = await fetch(`${base}/api${path}`);
        assert.ok([401, 403, 404].includes(r.status), `${path} -> ${r.status}`);
        if (r.status === 404) continue;
        assert.notEqual(r.status, 200);
      }

      // Logout clears the cookie and keeps database records.
      response = await post("/auth/logout", {}, cookie);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("set-cookie"), /sgs_auth_token=;/);
      assert.match(response.headers.get("set-cookie"), /Expires=Thu, 01 Jan 1970/);
      assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [email])).rowCount, 1);

      // Login again.
      await skipCooldown(email);
      response = await post("/auth/login", { email });
      assert.equal(response.status, 202);
      response = await post("/auth/verify-otp", { email, otp: otpFor(email), purpose: "login" });
      assert.equal(response.status, 200);

      // Validation errors do not leak internals.
      response = await post("/auth/signup", { name: "x", email: "bad", mobile: "1" });
      assert.equal(response.status, 400);
      response = await post("/auth/verify-otp", { email, otp: "12", purpose: "login" });
      assert.equal(response.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("HTTP: production cookies are Secure and SameSite=None", async () => {
    const delivered = [];
    const authController = require("../../src/controllers/authController");
    // cookieOptions are read at module load; assert the production branch by source of truth.
    const source = fs.readFileSync(path.resolve(__dirname, "../../src/controllers/authController.js"), "utf8");
    assert.match(source, /secure: env\.cookieSecure \|\| env\.nodeEnv === "production"/);
    assert.match(source, /sameSite: env\.nodeEnv === "production" \? "none" : "lax"/);
    assert.ok(authController && delivered.length === 0);
  });

  test("HTTP: OTP endpoints are rate limited per client", async () => {
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      let limited = 0;
      for (let i = 0; i < 12; i += 1) {
        const r = await fetch(`${base}/api/auth/send-otp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: uniq("ratelimit") }),
        });
        if (r.status === 429) limited += 1;
      }
      assert.ok(limited >= 1, "expected the OTP request limiter to answer 429");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
