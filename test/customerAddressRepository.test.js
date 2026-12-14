const assert = require("node:assert/strict");
const test = require("node:test");
const pool = require("../src/config/database");
const AppError = require("../src/utils/appError");
const customerRepository = require("../src/repositories/customerRepository");

function installClient(query) {
  const originalConnect = pool.connect;
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      return query(sql, values);
    },
    release() {
      calls.push({ sql: "RELEASE" });
    },
  };
  pool.connect = async () => client;
  return {
    calls,
    restore() {
      pool.connect = originalConnect;
    },
  };
}

test("rejects a fourth saved address and rolls the transaction back", async () => {
  const mock = installClient((sql) => {
    if (/SELECT COUNT\(\*\)/i.test(sql)) {
      return { rows: [{ count: 3 }] };
    }
    return { rows: [] };
  });

  try {
    await assert.rejects(
      customerRepository.createCustomerAddress("customer-1", {
        recipient_name: "Priya Sharma",
        mobile: "+919876543210",
        address_line_1: "12 Example Road",
        city: "Hyderabad",
        state: "Telangana",
        postal_code: "500001",
      }),
      (error) =>
        error instanceof AppError &&
        error.statusCode === 409 &&
        error.message === "You can save up to 3 addresses.",
    );
    assert.ok(mock.calls.some((call) => call.sql === "ROLLBACK"));
    assert.equal(
      mock.calls.some((call) => /INSERT INTO addresses/i.test(call.sql)),
      false,
    );
  } finally {
    mock.restore();
  }
});

test("creating a primary address clears the previous primary in the same transaction", async () => {
  const mock = installClient((sql, values) => {
    if (/SELECT COUNT\(\*\)/i.test(sql)) {
      return { rows: [{ count: 2 }] };
    }
    if (/INSERT INTO addresses/i.test(sql)) {
      return {
        rows: [{ id: "address-3", is_default: values[10] }],
      };
    }
    return { rows: [] };
  });

  try {
    const address = await customerRepository.createCustomerAddress("customer-1", {
      label: "Work",
      recipient_name: "Priya Sharma",
      mobile: "+919876543210",
      address_line_1: "12 Example Road",
      city: "Hyderabad",
      state: "Telangana",
      postal_code: "500001",
      is_default: true,
    });

    const clearDefaultsIndex = mock.calls.findIndex((call) =>
      /UPDATE addresses SET is_default = FALSE WHERE user_id = \$1/i.test(
        call.sql,
      ),
    );
    const insertIndex = mock.calls.findIndex((call) =>
      /INSERT INTO addresses/i.test(call.sql),
    );
    assert.equal(address.is_default, true);
    assert.ok(clearDefaultsIndex > 0);
    assert.ok(insertIndex > clearDefaultsIndex);
    assert.ok(mock.calls.some((call) => call.sql === "COMMIT"));
  } finally {
    mock.restore();
  }
});

test("making an edited address primary unsets other addresses for that customer", async () => {
  const existing = {
    id: "address-2",
    user_id: "customer-1",
    label: "Home",
    recipient_name: "Priya Sharma",
    mobile: "+919876543210",
    address_line_1: "12 Example Road",
    address_line_2: null,
    city: "Hyderabad",
    state: "Telangana",
    postal_code: "500001",
    country: "India",
    is_default: false,
  };
  const mock = installClient((sql, values) => {
    if (/SELECT \* FROM addresses/i.test(sql)) {
      assert.deepEqual(values, ["address-2", "customer-1"]);
      return { rows: [existing] };
    }
    if (/UPDATE addresses SET[\s\S]*RETURNING \*/i.test(sql)) {
      return { rows: [{ ...existing, label: values[2], is_default: values[11] }] };
    }
    return { rows: [] };
  });

  try {
    const address = await customerRepository.updateCustomerAddress(
      "address-2",
      "customer-1",
      { label: "Work", is_default: true },
    );
    const unset = mock.calls.findIndex((call) =>
      /UPDATE addresses SET is_default = FALSE WHERE user_id = \$1 AND id <> \$2/i.test(
        call.sql,
      ),
    );
    const update = mock.calls.findIndex((call) =>
      /UPDATE addresses SET[\s\S]*RETURNING \*/i.test(call.sql),
    );

    assert.equal(address.is_default, true);
    assert.equal(address.label, "Work");
    assert.ok(unset > 0);
    assert.ok(update > unset);
    assert.ok(mock.calls.some((call) => call.sql === "COMMIT"));
  } finally {
    mock.restore();
  }
});
