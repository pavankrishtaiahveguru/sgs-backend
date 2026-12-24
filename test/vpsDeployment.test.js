// Long-running (VPS) deployment checks. Local temporary directories only: the
// child processes get a database URL that points at a closed local port, dummy
// provider keys, and never contact PostgreSQL, Razorpay, Resend or any courier.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

const backendRoot = path.resolve(__dirname, "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-vps-"));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function productionEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    PORT: "5871",
    FRONTEND_URL: "https://shop.example.test",
    CORS_ALLOWED_ORIGINS: "https://shop.example.test",
    DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none",
    DATABASE_SSL: "false",
    JWT_SECRET: "x".repeat(40),
    JWT_EXPIRES_IN: "7d",
    COOKIE_SECURE: "true",
    TRUST_PROXY_HOPS: "1",
    DEV_OTP_ENABLED: "false",
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_dummy_not_real",
    RESEND_FROM_EMAIL: "orders@shop.example.test",
    RAZORPAY_KEY_ID: "rzp_live_dummy",
    RAZORPAY_KEY_SECRET: "dummy",
    RAZORPAY_WEBHOOK_SECRET: "dummy",
    ...extra,
  };
}

function validate(env) {
  const result = spawnSync(
    process.execPath,
    ["-e", 'require("./src/config/env").validateEnvironment({ requireDatabase: false })'],
    { cwd: backendRoot, env, encoding: "utf8" },
  );
  return { status: result.status, text: `${result.stderr}${result.stdout}` };
}

test("production validation rejects missing, relative and application-local upload directories", () => {
  const persistent = fs.mkdtempSync(path.join(scratch, "persist-"));
  const message = /UPLOAD_DIR must be an absolute persistent directory outside/;
  const missing = productionEnv();
  const relative = productionEnv({ UPLOAD_DIR: "./uploads" });
  const relativeOutside = productionEnv({ UPLOAD_DIR: "../sgs-uploads" });
  const insideApp = productionEnv({ UPLOAD_DIR: path.join(backendRoot, "uploads") });
  const appRoot = productionEnv({ UPLOAD_DIR: backendRoot });
  for (const env of [missing, relative, relativeOutside, insideApp, appRoot]) {
    const result = validate(env);
    assert.notEqual(result.status, 0, JSON.stringify(env.UPLOAD_DIR));
    assert.match(result.text, message);
  }
  const ok = validate(productionEnv({ UPLOAD_DIR: persistent }));
  assert.equal(ok.status, 0, ok.text);
});

test("verifyUploadStorage creates, reads and deletes a probe file and leaves nothing behind", async () => {
  const { env } = require("../src/config/env");
  const storage = require("../src/services/storageService");
  const original = env.uploadDir;
  try {
    const existing = fs.mkdtempSync(path.join(scratch, "ok-"));
    env.uploadDir = existing;
    await storage.verifyUploadStorage({ requireExisting: true });
    assert.deepEqual(fs.readdirSync(existing), []);

    // Development may create the directory; production must not.
    const missing = path.join(scratch, "missing", randomUUID());
    env.uploadDir = missing;
    await assert.rejects(storage.verifyUploadStorage({ requireExisting: true }), { statusCode: 503 });
    assert.equal(fs.existsSync(missing), false, "production must not create the directory");
    await storage.verifyUploadStorage();
    assert.equal(fs.existsSync(missing), true);

    // A file is not a directory.
    const aFile = path.join(scratch, "file.txt");
    fs.writeFileSync(aFile, "x");
    env.uploadDir = aFile;
    await assert.rejects(storage.verifyUploadStorage({ requireExisting: true }), { statusCode: 503 });

    // Read-only directory (skipped when running as root, which ignores modes).
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const readOnly = fs.mkdtempSync(path.join(scratch, "ro-"));
      fs.chmodSync(readOnly, 0o500);
      env.uploadDir = readOnly;
      await assert.rejects(storage.verifyUploadStorage({ requireExisting: true }), { statusCode: 503 });
      fs.chmodSync(readOnly, 0o700);
    }
  } finally {
    env.uploadDir = original;
  }
});

function startServer(env) {
  const child = spawn(process.execPath, ["src/server.js"], { cwd: backendRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  return { child, output: () => output };
}

async function waitFor(predicate, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test("server.js refuses to start without an existing upload directory", async () => {
  const missing = path.join(scratch, "not-provisioned", randomUUID());
  const { child, output } = startServer(productionEnv({ UPLOAD_DIR: missing, PORT: "5871" }));
  const [code] = await once(child, "exit");
  assert.notEqual(code, 0);
  assert.match(output(), /image storage directory/i);
  assert.equal(fs.existsSync(missing), false);
});

test("server.js serves /uploads over HTTP, reports the node runtime, and shuts down gracefully", async () => {
  const uploadDir = fs.mkdtempSync(path.join(scratch, "serve-"));
  const entity = randomUUID();
  const name = `${randomUUID()}.png`;
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(64, 7)]);
  fs.mkdirSync(path.join(uploadDir, "products", entity), { recursive: true });
  fs.writeFileSync(path.join(uploadDir, "products", entity, name), png);
  const port = 5880 + Math.floor(Math.random() * 100);
  const { child, output } = startServer(productionEnv({ UPLOAD_DIR: uploadDir, PORT: String(port) }));
  try {
    assert.ok(await waitFor(() => /listening on port/.test(output())), output());
    const base = `http://127.0.0.1:${port}`;

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.status, "ok");
    assert.equal(health.runtime, "node");

    const image = await fetch(`${base}/uploads/products/${entity}/${name}`);
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    assert.equal(image.headers.get("x-content-type-options"), "nosniff");
    assert.match(image.headers.get("cache-control"), /immutable/);
    // Anything outside the UUID layout is not served (probe file, traversal, dotfiles).
    for (const bad of ["/uploads/../package.json", "/uploads/.write-test", `/uploads/products/${entity}/x.png`]) {
      assert.notEqual((await fetch(`${base}${bad}`)).status, 200, bad);
    }

    const started = Date.now();
    child.kill("SIGTERM");
    const [code] = await once(child, "exit");
    assert.equal(code, 0, output());
    assert.ok(Date.now() - started < 10_000, "exits within the shutdown deadline");
    assert.match(output(), /SIGTERM received; shutting down API/);
    assert.deepEqual(fs.readdirSync(uploadDir).filter((f) => f.startsWith(".")), [], "no probe file left");
  } finally {
    child.kill("SIGKILL");
  }
});

test("PM2 ecosystem file runs the persistent entry point as a single fork-mode process", () => {
  const config = require("../deploy/ecosystem.config.cjs");
  const app = config.apps[0];
  assert.equal(app.script, "src/server.js");
  assert.equal(app.exec_mode, "fork");
  assert.equal(app.instances, 1);
  assert.ok(app.kill_timeout > 10_000, "PM2 waits longer than the API's own shutdown deadline");
  assert.equal(app.env_production.NODE_ENV, "production");
  assert.ok(!JSON.stringify(config).match(/api\/index\.js/));
  assert.equal(fs.existsSync(path.join(backendRoot, app.script)), true);
  // No secret values belong in the process file.
  assert.ok(!/KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL/i.test(JSON.stringify(app.env_production)));
});
