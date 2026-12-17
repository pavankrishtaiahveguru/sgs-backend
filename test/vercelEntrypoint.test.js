const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");

// Empty strings stop dotenv from filling these from a developer's .env.
const noDelhivery = Object.fromEntries(
  ["ENVIRONMENT", "API_BASE_URL", "API_TOKEN", "PICKUP_LOCATION", "ORIGIN_PINCODE", "WEBHOOK_TOKEN"]
    .map((name) => [`DELHIVERY_${name}`, ""]),
);

function load(envOverrides) {
  const saved = {};
  for (const key of Object.keys(envOverrides)) {
    saved[key] = process.env[key];
    if (envOverrides[key] === undefined) delete process.env[key];
    else process.env[key] = envOverrides[key];
  }
  for (const id of Object.keys(require.cache)) {
    if (id.includes(`${path.sep}sgs-backend${path.sep}`) && !id.includes("node_modules")) {
      delete require.cache[id];
    }
  }
  const handler = require("../api/index.js");
  return { handler, restore() { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
}

async function get(handler, url) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`);
    return { status: response.status, body: await response.json() };
  } finally {
    server.close();
  }
}

test("serverless handler health works with no database or secrets configured", async () => {
  const { handler, restore } = load({
    VERCEL: "1", DATABASE_URL: "", JWT_SECRET: "", NODE_ENV: "production",
    ...noDelhivery,
  });
  try {
    assert.equal(typeof handler, "function");
    const { status, body } = await get(handler, "/api/health");
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.deepEqual(body.database, { configured: false, status: "not_configured" });
  } finally {
    restore();
  }
});

test("health db probe reports unavailable without crashing", async () => {
  const { handler, restore } = load({
    VERCEL: "1", NODE_ENV: "production",
    DATABASE_URL: "postgres://user:secret@127.0.0.1:1/none",
    ...noDelhivery,
  });
  try {
    const { status, body } = await get(handler, "/api/health?check=db");
    assert.equal(status, 200);
    assert.equal(body.database.status, "unavailable");
    assert.equal(JSON.stringify(body).includes("secret"), false);
  } finally {
    restore();
  }
});

async function healthWith(overrides) {
  const { handler, restore } = load({
    VERCEL: "1", DATABASE_URL: "", ...noDelhivery, ...overrides,
  });
  try {
    return await get(handler, "/api/health");
  } finally {
    restore();
  }
}

const completeDelhivery = {
  DELHIVERY_ENVIRONMENT: "production",
  DELHIVERY_API_BASE_URL: "https://track.delhivery.com",
  DELHIVERY_API_TOKEN: "unit-test-token-value",
  DELHIVERY_PICKUP_LOCATION: "Test Warehouse",
  DELHIVERY_ORIGIN_PINCODE: "400001",
  DELHIVERY_WEBHOOK_TOKEN: "w".repeat(32),
};

test("serverless handler starts with no Delhivery settings and reports it", async () => {
  const { status, body } = await healthWith({ NODE_ENV: "production" });
  assert.equal(status, 200);
  assert.equal(body.status, "ok");
  assert.deepEqual(body.delhivery, { status: "not_configured" });
});

test("serverless handler starts with a complete Delhivery configuration", async () => {
  const { status, body } = await healthWith({ NODE_ENV: "production", ...completeDelhivery });
  assert.equal(status, 200);
  assert.deepEqual(body.delhivery, { status: "configured" });
});

for (const [name, override, expected] of [
  ["a missing origin pincode", { DELHIVERY_ORIGIN_PINCODE: "" }, "incomplete"],
  ["only an API token", {
    ...noDelhivery, DELHIVERY_API_TOKEN: "unit-test-token-value",
  }, "incomplete"],
  ["a short webhook token", { DELHIVERY_WEBHOOK_TOKEN: "short" }, "invalid"],
  ["a wrong API host", { DELHIVERY_API_BASE_URL: "https://example.invalid" }, "invalid"],
  ["an out-of-range cache TTL", { DELHIVERY_RATE_CACHE_TTL_SECONDS: "999" }, "invalid"],
]) {
  test(`serverless handler stays healthy with ${name}`, async () => {
    const { status, body } = await healthWith({
      NODE_ENV: "production", ...completeDelhivery, ...override,
    });
    assert.equal(status, 200);
    assert.equal(body.status, "ok");
    assert.deepEqual(body.delhivery, { status: expected });
    assert.equal(JSON.stringify(body).includes("unit-test-token-value"), false);
  });
}

test("public routes and local startup validation ignore incomplete Delhivery settings", async () => {
  const { handler, restore } = load({
    VERCEL: "1", NODE_ENV: "development", DATABASE_URL: "postgres://x:x@127.0.0.1:1/none",
    FRONTEND_URL: "http://localhost:3000", JWT_SECRET: "j".repeat(32), JWT_EXPIRES_IN: "1h",
    ...noDelhivery, DELHIVERY_API_TOKEN: "unit-test-token-value",
    DELHIVERY_RATE_CACHE_TTL_SECONDS: "999",
  });
  try {
    assert.doesNotThrow(() => require("../src/config/env").validateEnvironment());
    // Reaches the database layer, rather than the startup failure response.
    const { status, body } = await get(handler, "/api/categories");
    assert.notEqual(body.status, "startup_failed");
    assert.notEqual(status, 404);
  } finally {
    restore();
  }
});
