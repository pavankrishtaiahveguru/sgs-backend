const assert = require("node:assert/strict");
const test = require("node:test");
const AppError = require("../src/utils/appError");
const { env } = require("../src/config/env");
const {
  statusFromDelhiveryEvent,
  parseScanPush,
  extractDocumentedScans,
} = require("../src/services/delhiveryTracking");
const {
  verifyPrepaidServiceability,
  buildManifestPayload,
  prepareManifestPayload,
  extractLabelUrl,
  authenticateWebhook,
} = require("../src/services/delhiveryService");
const {
  createDelhiveryClient,
  safeCarrierMessage,
} = require("../src/services/delhiveryClient");
const { sanitizePayload } = require("../src/utils/delhiveryDiagnosticsSanitizer");

test("maps only documented forward Delhivery milestones", () => {
  assert.equal(statusFromDelhiveryEvent("UD", "Dispatched"), "OUT_FOR_DELIVERY");
  assert.equal(statusFromDelhiveryEvent("UD", "In Transit"), "SHIPPED");
  assert.equal(statusFromDelhiveryEvent("UD", "Pending"), null);
  assert.equal(statusFromDelhiveryEvent("DL", "Delivered"), "DELIVERED");
  assert.equal(statusFromDelhiveryEvent("RT", "Returned"), null);
  assert.equal(statusFromDelhiveryEvent("unknown", "Delivered"), null);
});

test("parses and fingerprints documented Scan Push events idempotently", () => {
  const payload = {
    Shipment: {
      AWB: "1234567890",
      ReferenceNo: "SGS-ORDER-1",
      NSLCode: "UD",
      Status: {
        Status: "In Transit",
        StatusType: "UD",
        StatusDateTime: "2026-03-16 10:30:00",
        StatusLocation: "Mumbai",
      },
    },
  };
  const first = parseScanPush(payload);
  const second = parseScanPush(payload);

  assert.ok(first);
  assert.equal(first.normalizedStatus, "SHIPPED");
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.eventTimestamp.toISOString(), "2026-03-16T05:00:00.000Z");
  assert.equal(extractDocumentedScans({ Shipment: [payload.Shipment] }).length, 1);
});

test("requires prepaid serviceability for the exact destination pincode", () => {
  const serviceable = verifyPrepaidServiceability({
    delivery_codes: [{
      postal_code: { pin: 400001, pre_paid: "Y", remarks: "" },
    }],
  }, "400001");
  const unavailable = verifyPrepaidServiceability({
    delivery_codes: [{
      postal_code: { pin: "400001", pre_paid: "N", remarks: "Not serviceable" },
    }],
  }, "400001");

  assert.equal(serviceable.serviceable, true);
  assert.equal(unavailable.serviceable, false);
  assert.equal(
    verifyPrepaidServiceability({ delivery_codes: [] }, "400001").serviceable,
    false,
  );
});

test("builds a prepaid manifestation from saved order data and rejects missing fields", () => {
  const payload = buildManifestPayload({
    order_number: "SGS-ORDER-1",
    total_amount: "398.00",
    package_weight_grams: "250.000",
    payment_method: "upi",
    customer_name: "Test Customer",
    customer_mobile: "9876543210",
    shipping_address: {
      address_line_1: "10 Test Street",
      city: "Mumbai",
      state: "Maharashtra",
      postal_code: "400001",
      country: "India",
    },
    items: [{ product_name: "Test Product", variant_name: "Gold", quantity: 2 }],
  }, "Main Pickup");

  assert.deepEqual(payload.pickup_location, { name: "Main Pickup" });
  assert.deepEqual(payload.shipments[0], {
    name: "Test Customer",
    add: "10 Test Street",
    pin: "400001",
    city: "Mumbai",
    state: "Maharashtra",
    country: "India",
    phone: "9876543210",
    order: "SGS-ORDER-1",
    payment_mode: "Prepaid",
    products_desc: "Test Product (Gold) x2",
    total_amount: "398.00",
    quantity: "2",
    weight: 250,
    waybill: "",
    shipping_mode: "Surface",
  });
  assert.throws(
    () => buildManifestPayload({
      order_number: "SGS-ORDER-2",
      total_amount: "100.00",
      package_weight_grams: 100,
      payment_method: "upi",
      shipping_address: { postal_code: "400001" },
      items: [],
    }, "Main Pickup"),
    (error) => error instanceof AppError && error.statusCode === 400,
  );
});

test("maps captured online payment methods to the exact prepaid provider value", () => {
  const order = {
    order_number: "SGS-ORDER-PAYMENT-MODE",
    total_amount: "100.00",
    package_weight_grams: 250,
    customer_name: "Test Customer",
    customer_mobile: "9876543210",
    shipping_address: {
      address_line_1: "Test Address",
      city: "Mumbai",
      state: "Maharashtra",
      postal_code: "400001",
      country: "India",
    },
    items: [{ product_name: "Test Product", quantity: 1 }],
  };
  const cases = [
    { payment_method: "razorpay", expected: "Prepaid" },
    { payment_method: "card", expected: "Prepaid" },
    { payment_method: "netbanking", expected: "Prepaid" },
    { payment_method: "wallet", expected: "Prepaid" },
    { payment_method: "upi", expected: "Prepaid" },
    { payment_mode: "Pickup", expected: "Pickup" },
    { payment_mode: "REPL", expected: "REPL" },
  ];

  for (const { payment_method, payment_mode, expected } of cases) {
    const payload = buildManifestPayload({
      ...order,
      payment_method,
      payment_mode,
    }, "Main Pickup");
    assert.equal(payload.shipments[0].payment_mode, expected);
  }
});

test("rejects COD and unsupported payment methods instead of falling back to prepaid", () => {
  const order = {
    order_number: "SGS-ORDER-UNSUPPORTED-PAYMENT",
    total_amount: "100.00",
    package_weight_grams: 250,
    customer_name: "Test Customer",
    customer_mobile: "9876543210",
    shipping_address: {
      address_line_1: "Test Address",
      city: "Mumbai",
      state: "Maharashtra",
      postal_code: "400001",
      country: "India",
    },
    items: [{ product_name: "Test Product", quantity: 1 }],
  };

  for (const paymentMethod of ["COD", "cod", "cash", "cash_on_delivery", null, undefined]) {
    assert.throws(
      () => buildManifestPayload({
        ...order,
        payment_method: paymentMethod,
      }, "Main Pickup"),
      (error) => error instanceof AppError && error.statusCode === 409,
    );
  }
  assert.throws(
    () => buildManifestPayload({
      ...order,
      payment_method: "COD",
      payment_mode: "Prepaid",
    }, "Main Pickup"),
    (error) => error instanceof AppError && error.statusCode === 409,
  );
  assert.throws(
    () => buildManifestPayload({
      ...order,
      payment_method: "upi",
      payment_mode: "COD",
    }, "Main Pickup"),
    (error) => error instanceof AppError && error.statusCode === 409,
  );
});

test("maps the stored TN005 order weight to numeric Delhivery grams", () => {
  for (const quantity of [1, 2]) {
    const storedWeightGrams = quantity * 250;
    const prepared = prepareManifestPayload({
      id: "order-id",
      order_number: "SGS-TN005-MOCK",
      total_amount: "1599.00",
      package_weight_grams: String(storedWeightGrams),
      payment_method: "upi",
      shipment_id: "shipment-id",
      customer_name: "Test Customer",
      customer_mobile: "9876543210",
      shipping_address: {
        address_line_1: "Test Address",
        city: "Kamareddy",
        state: "Telangana",
        postal_code: "503111",
        country: "India",
      },
      items: [{
        product_name: "Temple-style Necklace Set",
        sku: "TN005",
        quantity,
      }],
    }, "Test Pickup");

    assert.equal(
      prepared.diagnosticMetadata.internal_package_weight_grams,
      storedWeightGrams,
    );
    assert.equal(prepared.diagnosticMetadata.internal_field, "package_weight_grams");
    assert.equal(prepared.diagnosticMetadata.internal_package_weight_unit, "g");
    assert.equal(prepared.diagnosticMetadata.provider_weight_field, "weight");
    assert.equal(prepared.diagnosticMetadata.provider_weight_value, storedWeightGrams);
    assert.equal(prepared.diagnosticMetadata.provider_weight_unit, "gms");
    assert.equal(prepared.payload.shipments[0].weight, storedWeightGrams);
    assert.equal(typeof prepared.payload.shipments[0].weight, "number");
    assert.equal(prepared.payload.shipments[0].quantity, String(quantity));
  }
});

test("sends a stored multi-product package total to Delhivery without recalculating it", () => {
  const prepared = prepareManifestPayload({
    order_number: "SGS-MULTI-PRODUCT-WEIGHT",
    total_amount: "2500.00",
    package_weight_grams: "1300.000",
    payment_method: "upi",
    customer_name: "Test Customer",
    customer_mobile: "9876543210",
    shipping_address: {
      address_line_1: "Test Address",
      city: "Kamareddy",
      state: "Telangana",
      postal_code: "503111",
      country: "India",
    },
    items: [
      { product_name: "Product A", quantity: 2 },
      { product_name: "Product B", quantity: 3 },
      { product_name: "Product C", quantity: 1 },
    ],
  }, "Test Pickup");

  assert.equal(prepared.payload.shipments[0].weight, 1300);
  assert.equal(prepared.payload.shipments[0].quantity, "6");
});

test("does not multiply or convert the already-total stored order weight", () => {
  const prepared = prepareManifestPayload({
    order_number: "SGS-TN005-STORED-TOTAL",
    total_amount: "1599.00",
    package_weight_grams: "250.000",
    payment_method: "upi",
    customer_name: "Test Customer",
    customer_mobile: "9876543210",
    shipping_address: {
      address_line_1: "Test Address",
      city: "Kamareddy",
      state: "Telangana",
      postal_code: "503111",
      country: "India",
    },
    items: [{ product_name: "Temple-style Necklace Set", sku: "TN005", quantity: 2 }],
  }, "Test Pickup");

  assert.equal(prepared.payload.shipments[0].weight, 250);
  assert.notEqual(prepared.payload.shipments[0].weight, 500);
  assert.notEqual(prepared.payload.shipments[0].weight, 0.25);
});

test("rejects missing and invalid stored shipment weights", () => {
  const order = {
    order_number: "SGS-ORDER-WEIGHT",
    total_amount: "100.00",
    shipping_address: { postal_code: "400001" },
    items: [{ product_name: "Test Product", quantity: 1 }],
  };
  for (const packageWeightGrams of [undefined, null, 0, -1, "invalid", ""]) {
    assert.throws(
      () => buildManifestPayload({
        ...order,
        package_weight_grams: packageWeightGrams,
      }, "Main Pickup"),
      (error) => error instanceof AppError && error.statusCode === 400 &&
        /stored shipment weight/i.test(error.message),
    );
  }
});

test("accepts only HTTPS Amazon S3 label links", () => {
  assert.equal(
    extractLabelUrl({ label: { url: "https://bucket.s3.amazonaws.com/label.pdf" } }),
    "https://bucket.s3.amazonaws.com/label.pdf",
  );
  assert.equal(extractLabelUrl({ url: "https://example.com/label.pdf" }), null);
});

test("sends authenticated requests and encodes manifestation data", async () => {
  let captured;
  const client = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "test-secret",
    diagnosticsWriter: async () => {},
    fetchImpl: async (url, options) => {
      captured = { url: new URL(url), options };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ waybill: "1234567890" }),
      };
    },
  });

  const response = await client.createManifest({
    pickup_location: { name: "Main Pickup" },
    shipments: [{ order: "SGS-ORDER-1" }],
  });
  const form = new URLSearchParams(captured.options.body);

  assert.equal(response.waybill, "1234567890");
  assert.equal(captured.url.pathname, "/api/cmu/create.json");
  assert.equal(captured.options.headers.Authorization, "Token test-secret");
  assert.equal(captured.options.headers["Content-Type"], "application/json");
  assert.equal(form.get("format"), "json");
  assert.deepEqual(JSON.parse(form.get("data")), {
    pickup_location: { name: "Main Pickup" },
    shipments: [{ order: "SGS-ORDER-1" }],
  });
});

test("URL-encodes provider weight and records the internal-to-provider diagnostic mapping", async () => {
  const captured = [];
  const diagnostics = [];
  const client = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "test-secret",
    diagnosticsWriter: async (entry) => { diagnostics.push(entry); },
    fetchImpl: async (url, options) => {
      captured.push({ url: new URL(url), options });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ mock: true }),
      };
    },
  });

  for (const quantity of [1, 2]) {
    const storedWeightGrams = quantity * 250;
    const prepared = prepareManifestPayload({
      order_number: "SGS-TN005-MOCK",
      total_amount: "1599.00",
      package_weight_grams: storedWeightGrams,
      payment_method: "upi",
      shipment_id: "shipment-id",
      customer_name: "Test Customer",
      customer_mobile: "9876543210",
      shipping_address: {
        address_line_1: "Test Address",
        city: "Kamareddy",
        state: "Telangana",
        postal_code: "503111",
        country: "India",
      },
      items: [{
        product_name: "Temple-style Necklace Set",
        sku: "TN005",
        quantity,
      }],
    }, "Test Pickup");

    await client.createManifest(prepared.payload, {
      orderId: "order-id",
      orderNumber: "SGS-TN005-MOCK",
      shipmentId: "shipment-id",
      diagnosticMetadata: prepared.diagnosticMetadata,
    });

    const request = captured.at(-1);
    const diagnostic = diagnostics.at(-1);
    const form = new URLSearchParams(request.options.body);
    const requestBody = JSON.parse(form.get("data"));
    const sanitizedDiagnostic = sanitizePayload(diagnostic.requestPayload);
    const diagnosticMetadata = sanitizedDiagnostic.diagnostic_metadata;

    assert.equal(form.get("format"), "json");
    assert.equal(request.url.pathname, "/api/cmu/create.json");
    assert.deepEqual(requestBody, prepared.payload);
    assert.equal(requestBody.shipments[0].quantity, String(quantity));
    assert.equal(requestBody.shipments[0].weight, storedWeightGrams);
    assert.equal(typeof requestBody.shipments[0].weight, "number");
    assert.equal(diagnostic.httpStatus, 200);
    assert.equal(diagnosticMetadata.internal_field, "package_weight_grams");
    assert.equal(diagnosticMetadata.internal_package_weight_grams, storedWeightGrams);
    assert.equal(diagnosticMetadata.provider_weight_field, "weight");
    assert.equal(diagnosticMetadata.provider_weight_value, storedWeightGrams);
    assert.equal(diagnosticMetadata.provider_weight_unit, "gms");
    assert.equal(
      sanitizedDiagnostic.body.shipments[0].name,
      "[REDACTED]",
    );
    assert.deepEqual(diagnostic.responsePayload, { mock: true });
  }
});

test("redacts credentials from carrier error messages", () => {
  assert.equal(
    safeCarrierMessage("Authorization failed: Token secret-value"),
    "Authorization failed: [redacted]",
  );
});

test("authenticates Scan Push with the configured shared header token", () => {
  const previousHeader = env.delhiveryWebhookAuthHeader;
  const previousToken = env.delhiveryWebhookToken;
  env.delhiveryWebhookAuthHeader = "x-delhivery-webhook-auth";
  env.delhiveryWebhookToken = "x".repeat(40);
  try {
    assert.doesNotThrow(() => authenticateWebhook({
      get: (name) => name === "x-delhivery-webhook-auth" ? "x".repeat(40) : undefined,
    }));
    assert.throws(
      () => authenticateWebhook({ get: () => "wrong" }),
      (error) => error instanceof AppError && error.statusCode === 401,
    );
    env.delhiveryWebhookToken = "short";
    assert.throws(
      () => authenticateWebhook({ get: () => "short" }),
      (error) => error instanceof AppError && error.statusCode === 503,
    );
  } finally {
    env.delhiveryWebhookAuthHeader = previousHeader;
    env.delhiveryWebhookToken = previousToken;
  }
});

test("does not include the configured API token in carrier error details", async () => {
  const client = createDelhiveryClient({
    baseUrl: "https://staging-express.delhivery.com",
    token: "secret-token-value",
    diagnosticsWriter: async () => {},
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({
        message: "Invalid credential: secret-token-value",
      }),
    }),
  });

  await assert.rejects(
    client.checkPincode("400001"),
    (error) => error instanceof AppError &&
      error.statusCode === 502 &&
      !error.message.includes("secret-token-value"),
  );
});

test("manifest sends only the stored actual weight and no undocumented dimension fields", () => {
  const prepared = prepareManifestPayload({
    order_number: "SGS-ACTUAL-WEIGHT",
    total_amount: "500.00",
    payment_method: "upi",
    customer_name: "Test Customer",
    customer_mobile: "9876543210",
    shipping_address: {
      address_line_1: "10 Test Street",
      city: "Mumbai",
      state: "Maharashtra",
      postal_code: "400001",
      country: "India",
    },
    items: [{ product_name: "Test Product", variant_name: null, quantity: 1 }],
    package_weight_grams: "750.000",
    package_length_cm: 40,
    package_width_cm: 30,
    package_height_cm: 20,
  }, "Main Pickup");
  const shipment = prepared.payload.shipments[0];
  assert.equal(shipment.weight, 750);
  assert.equal(shipment.shipping_mode, "Surface");
  // The documentation available to this project does not establish dimension
  // or chargeable-weight fields on the manifest, so none may be invented.
  for (const key of Object.keys(shipment)) {
    assert.doesNotMatch(key, /length|width|height|breadth|dimension|chargeable|volumetric/i);
  }
});
