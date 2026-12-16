const assert = require("node:assert/strict");
const test = require("node:test");
const { errorHandler } = require("../src/middlewares/errorMiddleware");

function handle(error) {
  const result = {};
  const request = { get: () => undefined, method: "DELETE", path: "/x", originalUrl: "/x" };
  const response = {
    headersSent: false,
    set() { return this; },
    status(code) { result.status = code; return this; },
    json(body) { result.body = body; return this; },
  };
  errorHandler(error, request, response, () => {});
  return result;
}

const databaseError = (code) => Object.assign(new Error("database"), { code });

test("foreign key violations (23503) and RESTRICT violations (23001) both return 409", () => {
  for (const code of ["23503", "23001"]) {
    const { status, body } = handle(databaseError(code));
    assert.equal(status, 409);
    assert.match(body.message, /in use or does not exist/);
  }
});

test("other database errors keep their existing responses", (t) => {
  t.mock.method(console, "error", () => {});
  assert.equal(handle(databaseError("23505")).status, 409);
  assert.equal(handle(databaseError("23514")).status, 500);
  assert.equal(handle(databaseError("ECONNREFUSED")).status, 502);
});
