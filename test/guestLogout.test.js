const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const pool = require("../src/config/database");
const orderRepository = require("../src/repositories/orderRepository");
const app = require("../src/app");

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("guest logout revokes token hashes without returning credentials", async () => {
  const token = "a".repeat(64);
  const originalRevoke = orderRepository.revokeGuestOrderAccess;
  let revokedHashes;
  orderRepository.revokeGuestOrderAccess = async (hashes) => {
    revokedHashes = hashes;
  };

  try {
    const response = await fetch(`${baseUrl}/api/guest/logout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tokens: [token, token] }),
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(JSON.stringify(body).includes(token), false);
    assert.deepEqual(revokedHashes, [
      createHash("sha256").update(token).digest("hex"),
    ]);
  } finally {
    orderRepository.revokeGuestOrderAccess = originalRevoke;
  }
});

test("guest logout rejects malformed access tokens", async () => {
  const response = await fetch(`${baseUrl}/api/guest/logout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tokens: ["not-a-token"] }),
  });

  assert.equal(response.status, 400);
});

test("guest token revocation writes only token hashes to the revocation table", async () => {
  const originalConnect = pool.connect;
  const statements = [];
  pool.connect = async () => ({
    async query(statement, parameters) {
      statements.push({ statement, parameters });
      return { rowCount: 1, rows: [] };
    },
    release() {},
  });

  const tokenHash = "b".repeat(64);
  try {
    await orderRepository.revokeGuestOrderAccess([tokenHash]);

    assert.equal(statements[0].statement, "BEGIN");
    assert.match(statements[1].statement, /pg_advisory_xact_lock/i);
    assert.match(statements[1].statement, /guest-checkout:/i);
    assert.deepEqual(statements[1].parameters, [[tokenHash]]);
    assert.match(statements[2].statement, /INSERT INTO guest_access_token_revocations/i);
    assert.match(statements[2].statement, /ON CONFLICT \(token_hash\) DO NOTHING/i);
    assert.deepEqual(statements[2].parameters, [[tokenHash]]);
    assert.equal(statements[3].statement, "COMMIT");
    assert.doesNotMatch(
      statements.map(({ statement }) => statement).join("\n"),
      /\b(?:UPDATE|DELETE)\s+orders\b/i,
    );
    assert.doesNotMatch(
      statements.map(({ statement }) => statement).join("\n"),
      /\b(?:UPDATE|DELETE)\s+guest_order_access\b/i,
    );
  } finally {
    pool.connect = originalConnect;
  }
});

test("guest order token revocation lookup uses a parameterized hash", async () => {
  const originalQuery = pool.query;
  let statement;
  let parameters;
  pool.query = async (query, values) => {
    statement = query;
    parameters = values;
    return { rows: [{ "?column?": 1 }] };
  };

  try {
    const tokenHash = "b".repeat(64);
    assert.equal(await orderRepository.isGuestOrderTokenRevoked(tokenHash), true);
    assert.match(statement, /FROM guest_access_token_revocations/i);
    assert.match(statement, /token_hash = \$1/i);
    assert.deepEqual(parameters, [tokenHash]);
  } finally {
    pool.query = originalQuery;
  }
});
