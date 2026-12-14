const assert = require("node:assert/strict");
const test = require("node:test");
const AppError = require("../src/utils/appError");
const pool = require("../src/config/database");
const { env } = require("../src/config/env");
const {
  createDelhiveryClient,
} = require("../src/services/delhiveryClient");
const diagnosticsRepository = require("../src/repositories/delhiveryDiagnosticsRepository");
const {
  sanitizePayload,
} = require("../src/utils/delhiveryDiagnosticsSanitizer");

function response({ status = 200, body = {}, ok = status >= 200 && status < 300 } = {}) {
  return {
    ok,
    status,
    text: async () => typeof body === "string" ? body : JSON.stringify(body),
  };
}

test("records successful provider request metadata without logging headers or query strings", async () => {
  const entries = [];
  const client = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "unit-test-secret",
    environment: "staging",
    diagnosticsWriter: async (entry) => entries.push(entry),
    fetchImpl: async () => response({
      body: { delivery_codes: [{ postal_code: { pin: "400001", pre_paid: "Y" } }] },
    }),
  });

  await client.checkPincode("400001", {
    orderId: "10000000-0000-4000-8000-000000000001",
    orderNumber: "SGS-TEST-1",
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].operationName, "PINCODE_SERVICEABILITY");
  assert.equal(entries[0].httpMethod, "GET");
  assert.equal(entries[0].endpointPath, "/c/api/pin-codes/json/");
  assert.equal(entries[0].environment, "staging");
  assert.equal(entries[0].orderNumber, "SGS-TEST-1");
  assert.match(entries[0].requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(entries[0].httpStatus, 200);
  assert.equal(entries[0].success, true);
  assert.equal(typeof entries[0].durationMs, "number");
  assert.equal(Object.hasOwn(entries[0], "headers"), false);
});

test("records HTTP error status and provider diagnostic details", async () => {
  const entries = [];
  const client = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "unit-test-secret",
    diagnosticsWriter: async (entry) => entries.push(entry),
    fetchImpl: async () => response({
      status: 422,
      ok: false,
      body: { error_code: "PIN_INVALID", message: "Invalid destination" },
    }),
  });

  await assert.rejects(client.checkPincode("400001"), AppError);
  assert.equal(entries[0].httpStatus, 422);
  assert.equal(entries[0].success, false);
  assert.equal(entries[0].errorCode, "PIN_INVALID");
  assert.equal(entries[0].errorMessage, "Invalid destination");
});

test("classifies plain-text 401 and 403 responses as authentication and access failures", async () => {
  for (const { status, body, errorCode, errorMessage } of [
    {
      status: 401,
      body: "Login or API Key Required.",
      errorCode: "AUTHENTICATION_FAILED",
      errorMessage: "Login or API Key Required.",
    },
    {
      status: 403,
      body: "Staging API access is not enabled.",
      errorCode: "ACCESS_FORBIDDEN",
      errorMessage: "Staging API access is not enabled.",
    },
  ]) {
    const entries = [];
    const client = createDelhiveryClient({
      baseUrl: "https://staging-express.delhivery.com",
      token: "unit-test-secret",
      environment: "staging",
      diagnosticsWriter: async (entry) => entries.push(entry),
      fetchImpl: async () => response({ status, ok: false, body }),
    });

    await assert.rejects(client.checkPincode("524315"), AppError);
    assert.equal(entries[0].httpStatus, status);
    assert.equal(entries[0].errorCode, errorCode);
    assert.equal(entries[0].errorMessage, errorMessage);
    assert.equal(entries[0].responsePayload.raw_body, body);
  }
});

test("records network errors and timeouts", async () => {
  const networkEntries = [];
  const networkClient = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "unit-test-secret",
    diagnosticsWriter: async (entry) => networkEntries.push(entry),
    fetchImpl: async () => {
      const error = new Error("network detail");
      error.code = "ECONNRESET";
      throw error;
    },
  });
  await assert.rejects(networkClient.checkPincode("400001"));
  assert.equal(networkEntries[0].success, false);
  assert.equal(networkEntries[0].errorCode, "ECONNRESET");
  assert.equal(networkEntries[0].httpStatus, null);

  const timeoutEntries = [];
  const timeoutClient = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "unit-test-secret",
    timeoutMs: 5,
    diagnosticsWriter: async (entry) => timeoutEntries.push(entry),
    fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }),
  });
  await assert.rejects(timeoutClient.checkPincode("400001"), /timed out/i);
  assert.equal(timeoutEntries[0].errorCode, "TIMEOUT");
});

test("records malformed and empty responses without treating malformed JSON as successful", async () => {
  const entries = [];
  const client = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "unit-test-secret",
    diagnosticsWriter: async (entry) => entries.push(entry),
    fetchImpl: async () => response({ body: "not-json" }),
  });

  await assert.rejects(client.checkPincode("400001"), /unreadable response/i);
  assert.equal(entries[0].errorCode, "MALFORMED_JSON");
  assert.equal(entries[0].success, false);
  assert.equal(entries[0].responsePayload.raw_body, "not-json");

  const emptyEntries = [];
  const emptyClient = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "unit-test-secret",
    diagnosticsWriter: async (entry) => emptyEntries.push(entry),
    fetchImpl: async () => response({ body: "" }),
  });
  assert.equal(await emptyClient.checkPincode("400001"), null);
  assert.equal(emptyEntries[0].responsePayload, null);
});

test("recursively masks sensitive fields and inline personal data", () => {
  const sanitized = sanitizePayload({
    shipments: [{
      name: "Customer Name",
      add: "123 Example Street, City",
      phone: "9876543210",
      nested: {
        email: "customer@example.com",
        credentials: { token: "hidden" },
        note: "Contact customer@example.com at 9876543210",
      },
    }],
  }, ["top-secret"]);

  assert.equal(sanitized.shipments[0].name, "[REDACTED]");
  assert.equal(sanitized.shipments[0].add, "[REDACTED]");
  assert.equal(sanitized.shipments[0].phone, "[REDACTED]");
  assert.equal(sanitized.shipments[0].nested.email, "[REDACTED]");
  assert.equal(sanitized.shipments[0].nested.credentials, "[REDACTED]");
  assert.equal(sanitized.shipments[0].nested.note, "Contact [REDACTED] at [REDACTED]");
  assert.equal(sanitizePayload({ response: "echo top-secret" }, ["top-secret"]).response,
    "echo [REDACTED]");
});

test("sanitizes personal information in provider error messages", () => {
  const clientMessage = require("../src/services/delhiveryClient").safeCarrierMessage(
    "Invalid address: 12 Example Street, Apartment 4, contact customer@example.com, 9876543210",
  );
  assert.equal(clientMessage, "Invalid address=[REDACTED]");
});

test("persists sanitized diagnostic payloads and applies configured retention", async () => {
  const originalQuery = pool.query;
  const previousRetention = env.delhiveryDiagnosticsRetentionDays;
  const calls = [];
  pool.query = async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes("INSERT INTO delhivery_api_operations")) {
      return { rows: [{ id: "operation-id", created_at: "2026-12-11T00:00:00Z" }] };
    }
    return { rows: [] };
  };
  env.delhiveryDiagnosticsRetentionDays = 30;

  try {
    const operation = await diagnosticsRepository.createOperation({
      operationName: "SHIPMENT_MANIFEST",
      requestId: "10000000-0000-4000-8000-000000000002",
      requestPayload: {
        shipments: [{
          name: "Customer Name",
          add: "123 Example Street",
          phone: "9876543210",
          api_token: "unit-test-secret",
        }],
      },
      responsePayload: { status: "accepted" },
      success: true,
      durationMs: 17,
      sensitiveValues: ["unit-test-secret"],
    });

    assert.equal(operation.id, "operation-id");
    assert.match(calls[0].sql, /DELETE FROM delhivery_api_operations/);
    assert.deepEqual(calls[0].values, [30]);
    const insertValues = calls[1].values;
    const requestPayload = JSON.parse(insertValues[8]);
    assert.equal(requestPayload.shipments[0].name, "[REDACTED]");
    assert.equal(requestPayload.shipments[0].add, "[REDACTED]");
    assert.equal(requestPayload.shipments[0].phone, "[REDACTED]");
    assert.equal(requestPayload.shipments[0].api_token, "[REDACTED]");
    assert.equal(insertValues[11], true);
    assert.ok(insertValues[2] instanceof Date);
    assert.equal(insertValues[14], 17);
  } finally {
    pool.query = originalQuery;
    env.delhiveryDiagnosticsRetentionDays = previousRetention;
  }
});

test("lists diagnostics with bounded pagination and combined filters", async () => {
  const originalQuery = pool.query;
  const calls = [];
  pool.query = async (sql, values) => {
    calls.push({ sql, values });
    return sql.includes("COUNT(*)")
      ? { rows: [{ total: 14 }] }
      : { rows: [{ id: "operation-id" }] };
  };
  try {
    const result = await diagnosticsRepository.listOperations({
      orderNumber: "SGS-1",
      operation: "SHIPMENT_MANIFEST",
      success: false,
      page: 2,
      limit: 10,
    });
    assert.deepEqual(result.pagination, { page: 2, limit: 10, total: 14 });
    assert.match(calls[1].sql, /order_number ILIKE \$1/);
    assert.match(calls[1].sql, /operation_name = \$2/);
    assert.match(calls[1].sql, /success = \$3/);
    assert.match(calls[2].sql, /LIMIT \$4 OFFSET \$5/);
    assert.deepEqual(calls[2].values, ["%SGS-1%", "SHIPMENT_MANIFEST", false, 10, 10]);
  } finally {
    pool.query = originalQuery;
  }
});
