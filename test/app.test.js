const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const jwt = require("jsonwebtoken");
const { env } = require("../src/config/env");
const { guestCheckoutQuoteSchema } = require("../src/validators/guestValidators");
const adminRepository = require("../src/repositories/adminRepository");
const delhiveryDiagnosticsRepository = require("../src/repositories/delhiveryDiagnosticsRepository");
const orderRepository = require("../src/repositories/orderRepository");
const userRepository = require("../src/repositories/userRepository");
const customerService = require("../src/services/customerService");
const invoiceService = require("../src/services/invoiceService");
const orderService = require("../src/services/orderService");
const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-api-uploads-"));
env.uploadDir = uploadRoot;
const storageService = require("../src/services/storageService");
const app = require("../src/app");

if (!env.jwtSecret) env.jwtSecret = "unit-test-only-jwt-secret-not-for-production";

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
  await fs.promises.rm(uploadRoot, { recursive: true, force: true });
});

test("health endpoint returns the API status response", async () => {
  const response = await fetch(`${baseUrl}/api/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Shringar General Store API is running");
  assert.equal(body.status, "ok");
  assert.equal(typeof body.database.configured, "boolean");
  assert.equal(body.database.status, "not_checked");
  assert.equal(JSON.stringify(body).includes("postgres"), false);

  test("CORS allows the production frontend origin and handles preflight", async () => {
    const response = await fetch(`${baseUrl}/api/categories`, {
      method: "OPTIONS",
      headers: {
        origin: "https://shringar-general-store.vercel.app",
        "access-control-request-method": "GET",
      },
    });
    assert.equal(response.status, 204);
    assert.equal(
      response.headers.get("access-control-allow-origin"),
      "https://shringar-general-store.vercel.app",
    );
    assert.equal(
      response.headers.get("access-control-allow-credentials"),
      "true",
    );
  });

  test("CORS rejects untrusted origins", async () => {
    const response = await fetch(`${baseUrl}/api/categories`, {
      headers: { origin: "https://untrusted.example" },
    });
    assert.equal(
      response.headers.get("access-control-allow-origin"),
      null,
    );
  });

  test("non-API public route aliases remain reachable", async () => {
    const meResponse = await fetch(`${baseUrl}/auth/me`);
    assert.equal(meResponse.status, 401);
    const healthResponse = await fetch(`${baseUrl}/health`);
    assert.equal(healthResponse.status, 200);
  });
});

test("serves generated uploaded images without directory listings", async () => {
  const imagePath = await storageService.uploadCategoryImage({
    categoryId: "c1b2c3d4-e5f6-4789-8abc-0123456789ab",
    file: {
      originalname: "category.png",
      mimetype: "image/png",
      size: 8,
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    },
  });
  const response = await fetch(`${baseUrl}${imagePath}`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(
    Buffer.from(await response.arrayBuffer()),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );

  const directoryResponse = await fetch(`${baseUrl}/uploads/categories`);
  assert.equal(directoryResponse.status, 404);
});

test("OTP requests retain their rate limit and validate before database access", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "not-an-email" }),
    });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.equal(body.success, false);
    assert.ok(body.errors.length > 0);
  }

  const limitedResponse = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "not-an-email" }),
  });
  assert.equal(limitedResponse.status, 429);
});

test("unknown API routes use the standard error shape", async () => {
  const response = await fetch(`${baseUrl}/api/not-a-route`);
  const body = await response.json();

  assert.equal(response.status, 404);
  assert.equal(body.success, false);
  assert.equal(typeof body.message, "string");
  assert.ok(Array.isArray(body.errors));
});

test("product search rejects empty queries before database access", async () => {
  const response = await fetch(`${baseUrl}/api/products/search?q=%20`);
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.success, false);
  assert.ok(body.errors.some((error) => error.field === "q"));
});

test("admin profile endpoint rejects unauthenticated requests", async () => {
  const response = await fetch(`${baseUrl}/api/admin/auth/me`);
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication is required.");
});

test("Delhivery diagnostics require admin authentication", async () => {
  const response = await fetch(
    `${baseUrl}/api/admin/orders/diagnostics/delhivery`,
  );
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
});

test("admin Delhivery diagnostics support filtered pagination", async () => {
  const originalAdminFindById = adminRepository.findById;
  const originalListOperations = delhiveryDiagnosticsRepository.listOperations;
  let capturedFilters;
  adminRepository.findById = async (id) => ({ id, status: "active" });
  delhiveryDiagnosticsRepository.listOperations = async (filters) => {
    capturedFilters = filters;
    return {
      operations: [{ id: "operation-id", operation_name: "SHIPMENT_MANIFEST" }],
      pagination: { page: filters.page, limit: filters.limit, total: 1 },
    };
  };

  try {
    const token = jwt.sign(
      { sub: "admin-id", type: "admin", role: "admin" },
      env.jwtSecret,
    );
    const response = await fetch(
      `${baseUrl}/api/admin/orders/diagnostics/delhivery?order_number=SGS-1&operation=SHIPMENT_MANIFEST&success=false&page=2&limit=10`,
      { headers: { cookie: `sgs_admin_token=${token}` } },
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.data.operations[0].operation_name, "SHIPMENT_MANIFEST");
    assert.deepEqual(capturedFilters, {
      orderNumber: "SGS-1",
      operation: "SHIPMENT_MANIFEST",
      success: false,
      page: 2,
      limit: 10,
    });
  } finally {
    adminRepository.findById = originalAdminFindById;
    delhiveryDiagnosticsRepository.listOperations = originalListOperations;
  }
});

test("customer profile endpoint rejects unauthenticated requests", async () => {
  const response = await fetch(`${baseUrl}/api/auth/me`);
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication is required.");
});

test("invoice downloads require their existing account or guest order authentication", async () => {
  const orderId = "10000000-0000-4000-8000-000000000001";
  const routes = [
    `/api/admin/orders/${orderId}/invoice`,
    `/api/customer/orders/${orderId}/invoice`,
    `/api/guest/orders/${orderId}/invoice`,
  ];

  for (const route of routes) {
    const response = await fetch(`${baseUrl}${route}`);
    const body = await response.json();
    assert.equal(response.status, 401, route);
    assert.equal(body.success, false, route);
  }
});

test("authenticated invoice routes preserve admin, customer, and guest order ownership", async () => {
  const orderId = "10000000-0000-4000-8000-000000000001";
  const originalAdminFindById = adminRepository.findById;
  const originalUserFindById = userRepository.findById;
  const originalGetAdminOrderById = orderRepository.getAdminOrderById;
  const originalGetOwnOrder = customerService.getOwnOrder;
  const originalGetGuestOrder = orderService.getGuestOrder;
  const originalGenerateInvoice = invoiceService.generateInvoice;
  const calls = [];

  adminRepository.findById = async (id) => ({ id, status: "active" });
  userRepository.findById = async (id) => ({ id, status: "active" });
  orderRepository.getAdminOrderById = async (requestedOrderId) => ({
    id: requestedOrderId,
    order_number: "ADMIN-INVOICE-1",
  });
  customerService.getOwnOrder = async (userId, requestedOrderId) => {
    calls.push(["customer", userId, requestedOrderId]);
    return { id: requestedOrderId, order_number: "CUSTOMER-INVOICE-1" };
  };
  orderService.getGuestOrder = async (requestedOrderId, token) => {
    calls.push(["guest", requestedOrderId, token]);
    return { id: requestedOrderId, order_number: "GUEST-INVOICE-1" };
  };
  invoiceService.generateInvoice = async (order) => ({
    buffer: Buffer.from(`%PDF-${order.order_number}`),
    filename: `INV-${order.order_number}.pdf`,
  });

  try {
    const adminToken = jwt.sign(
      { sub: "admin-id", type: "admin", role: "admin" },
      env.jwtSecret,
    );
    const customerToken = jwt.sign(
      { sub: "customer-id", type: "customer" },
      env.jwtSecret,
    );
    const guestToken = "verified-order-specific-token";

    const adminResponse = await fetch(
      `${baseUrl}/api/admin/orders/${orderId}/invoice`,
      { headers: { cookie: `sgs_admin_token=${adminToken}` } },
    );
    const customerResponse = await fetch(
      `${baseUrl}/api/customer/orders/${orderId}/invoice`,
      { headers: { cookie: `sgs_auth_token=${customerToken}` } },
    );
    const guestResponse = await fetch(
      `${baseUrl}/api/guest/orders/${orderId}/invoice`,
      { headers: { "x-guest-order-token": guestToken } },
    );

    assert.equal(adminResponse.status, 200);
    assert.equal(customerResponse.status, 200);
    assert.equal(guestResponse.status, 200);
    for (const response of [adminResponse, customerResponse, guestResponse]) {
      assert.equal(response.headers.get("content-type"), "application/pdf");
      assert.equal(response.headers.get("cache-control"), "private, no-store, max-age=0");
      assert.match(Buffer.from(await response.arrayBuffer()).toString(), /^%PDF-/);
    }
    assert.deepEqual(calls, [
      ["customer", "customer-id", orderId],
      ["guest", orderId, guestToken],
    ]);
  } finally {
    adminRepository.findById = originalAdminFindById;
    userRepository.findById = originalUserFindById;
    orderRepository.getAdminOrderById = originalGetAdminOrderById;
    customerService.getOwnOrder = originalGetOwnOrder;
    orderService.getGuestOrder = originalGetGuestOrder;
    invoiceService.generateInvoice = originalGenerateInvoice;
  }
});

test("customer orders endpoint rejects unauthenticated requests", async () => {
  const response = await fetch(`${baseUrl}/api/customer/orders`);
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication is required.");
});

test("guest order creation validates its input without customer authentication", async () => {
  const response = await fetch(`${baseUrl}/api/guest/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      items: [],
      guest: { name: "Guest Customer", mobile: "+919876543210" },
      guest_access_token: "invalid",
      address: {},
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.success, false);
  assert.ok(body.errors.length > 0);
});

test("guest review route requires the existing order access token", async () => {
  const response = await fetch(`${baseUrl}/api/reviews/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      order_id: "9706a49f-239c-43ca-b8e9-3ee61c9f4f4e",
      product_id: "62ea2b1f-e2de-428c-88bd-50d7de3cf16a",
      rating: 5,
      title: "Lovely",
      comment: "Looks great.",
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "A valid guest order access token is required.");
});

test("guest checkout quote route is registered and validates the cart", async () => {
  const response = await fetch(`${baseUrl}/api/guest/checkout/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      items: [],
      delivery_pincode: "503111",
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.success, false);
  assert.ok(body.errors.some((error) => error.field === "items"));
});

test("guest quote accepts items, a six-digit delivery pincode, and an optional coupon", () => {
  const parsed = guestCheckoutQuoteSchema.safeParse({
    items: [{
      slug: "sample-product",
      variant_id: "10000000-0000-4000-8000-000000000001",
      quantity: 2,
    }],
    delivery_pincode: "503111",
    coupon_code: "DEMO10",
    guest_access_token: "a".repeat(64),
  });

  assert.equal(parsed.success, true);
});

test("admin API routes reject unauthenticated requests", async () => {
  const response = await fetch(`${baseUrl}/api/admin/products`);
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication is required.");
});

test("Delhivery admin actions remain behind admin authentication", async () => {
  const response = await fetch(
    `${baseUrl}/api/admin/orders/10000000-0000-4000-8000-000000000001/shipping/serviceability`,
    { method: "POST" },
  );
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication is required.");
});

test("SKU availability is restricted to authenticated administrators", async () => {
  const response = await fetch(
    `${baseUrl}/api/admin/products/sku-availability?sku=AB123`,
  );
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication is required.");
});

test("admin subcategory API rejects unauthenticated requests", async () => {
  const response = await fetch(`${baseUrl}/api/admin/subcategories`);
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication is required.");
});

test("category admin API rejects authenticated non-admin users", async () => {
  const token = jwt.sign(
    { sub: "customer-test-id", type: "customer", role: "customer" },
    env.jwtSecret,
  );
  const response = await fetch(`${baseUrl}/api/admin/categories`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.success, false);
  assert.equal(body.message, "Administrator access is required.");
});

test("admin notice endpoints reject unauthenticated requests", async () => {
  for (const [method, path] of [
    ["GET", "/api/admin/notices"],
    ["PUT", "/api/admin/notices"],
    ["PATCH", "/api/admin/notices/status"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" ? undefined : "{}",
    });
    assert.equal(response.status, 401, `${method} ${path}`);
  }
});
