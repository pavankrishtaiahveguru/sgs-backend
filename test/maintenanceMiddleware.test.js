const { test } = require("node:test");
const assert = require("node:assert/strict");
const maintenanceService = require("../src/services/maintenanceService");
const maintenanceGuard = require("../src/middlewares/maintenanceMiddleware");

function run(readSettings) {
  const original = maintenanceService.readSettings;
  maintenanceService.readSettings = readSettings;
  const response = { headers: {}, set(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  let nextCalled = false;
  return maintenanceGuard({ requestId: "t" }, response, () => { nextCalled = true; })
    .then(() => ({ response, nextCalled }))
    .finally(() => { maintenanceService.readSettings = original; });
}

test("guard lets requests through when maintenance is off", async () => {
  const { nextCalled, response } = await run(async () => ({ is_enabled: false }));
  assert.equal(nextCalled, true);
  assert.equal(response.code, undefined);
});

test("guard answers 503 with no-store when maintenance is on", async () => {
  const { nextCalled, response } = await run(async () => ({ is_enabled: true, heading: "H", message: "M", reopening_message: null, updated_by: "secret-admin" }));
  assert.equal(nextCalled, false);
  assert.equal(response.code, 503);
  assert.equal(response.headers["Cache-Control"], "no-store");
  assert.equal(response.body.maintenance, true);
  assert.ok(!JSON.stringify(response.body).includes("secret-admin"));
});

test("guard fails open if the settings cannot be read", async () => {
  const origError = console.error;
  console.error = () => {};
  try {
    const { nextCalled } = await run(async () => { throw Object.assign(new Error("db down"), { code: "ECONNREFUSED" }); });
    assert.equal(nextCalled, true);
  } finally { console.error = origError; }
});
