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

test("serverless handler starts with a complete production Delhivery configuration", async () => {
  const { status } = await healthWith({ NODE_ENV: "production", ...completeDelhivery });
  assert.equal(status, 200);
});

test("serverless handler refuses a partial production Delhivery configuration", async () => {
  const { status, body } = await healthWith({
    NODE_ENV: "production", ...completeDelhivery, DELHIVERY_ORIGIN_PINCODE: "",
  });
  assert.equal(status, 503);
  assert.equal(body.status, "startup_failed");
  assert.equal(JSON.stringify(body).includes("unit-test-token-value"), false);
});

test("serverless handler tolerates a partial Delhivery configuration outside production", async () => {
  const { status } = await healthWith({
    NODE_ENV: "development", ...completeDelhivery, DELHIVERY_ORIGIN_PINCODE: "",
  });
  assert.equal(status, 200);
});
