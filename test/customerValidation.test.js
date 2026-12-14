const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  customerStatusSchema,
  customerListQuerySchema,
  customerAddressSchema,
} = require("../src/validators/customerValidators");

test("accepts only ACTIVE and SUSPENDED customer statuses", () => {
  assert.deepEqual(customerStatusSchema.parse({ status: "ACTIVE" }), {
    status: "ACTIVE",
  });
  assert.deepEqual(customerStatusSchema.parse({ status: "SUSPENDED" }), {
    status: "SUSPENDED",
  });
  assert.equal(customerStatusSchema.safeParse({ status: "BLOCKED" }).success, false);
});

test("parses customer list search, status, and pagination", () => {
  const parsed = customerListQuerySchema.parse({
    search: "pavan",
    status: "ACTIVE",
    page: "2",
    limit: "10",
  });
  assert.equal(parsed.search, "pavan");
  assert.equal(parsed.status, "ACTIVE");
  assert.equal(parsed.page, 2);
  assert.equal(parsed.limit, 10);
});

test("saved addresses accept supported labels and Indian mobile numbers only", () => {
  const address = {
    label: "Home",
    recipient_name: "Priya Sharma",
    mobile: "+919876543210",
    address_line_1: "12 Example Road",
    address_line_2: "",
    city: "Hyderabad",
    state: "Telangana",
    postal_code: "500001",
    country: "India",
  };

  assert.equal(customerAddressSchema.safeParse(address).success, true);
  assert.equal(
    customerAddressSchema.safeParse({ ...address, label: "Office" }).success,
    false,
  );
  assert.equal(
    customerAddressSchema.safeParse({ ...address, mobile: "+14155552671" })
      .success,
    false,
  );
});
