const { beforeEach, test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { createHash, createHmac } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { env, validateEnvironment } = require("../src/config/env");
const { createCouponSchema, updateCouponSchema } = require("../src/validators/couponValidators");

const state = {};
const pool = {
  async connect() {
    return {
      async query(command) {
        if (command === "COMMIT") {
          state.commits += 1;
          state.events.push("transaction-committed");
        }
        if (command === "ROLLBACK") state.rollbacks += 1;
      },
      release() {},
    };
  },
};

const repository = {
  async getAddressById() {
    return {
      label: "Home",
      recipient_name: "Test Customer",
      mobile: "9999999999",
      address_line_1: "1 Test Street",
      address_line_2: null,
      city: "Kamareddy",
      state: "Telangana",
      postal_code: "123456",
      country: "India",
    };
  },
  async getProductForCheckout(slug, variant, _client, variantId, excludeOrderId) {
    state.lastProductLookup = { slug, variant, variantId, excludeOrderId };
    const product = Object.prototype.hasOwnProperty.call(state.products, slug)
      ? state.products[slug]
      : state.baseProduct;
    if (!product) return null;
    if (variantId) {
      return state.variantProduct?.variant_id === variantId
        ? state.variantProduct
        : { ...product, variant_id: null };
    }
    if (!variant) return product;
    return state.variantProduct?.variant_name === variant
      ? state.variantProduct
      : { ...product, variant_id: null };
  },
  async getCoupon() {
    return state.coupon;
  },
  async getCouponUsageCounts(_couponId, _userId, _client, guestMobile) {
    state.lastCouponUsageGuestMobile = guestMobile;
    return state.couponUsageCounts;
  },
  async getFirstOrderCount() {
    return state.firstOrderCount || 0;
  },
  async getCouponRestrictions(_couponId, productIds) {
    if (state.couponRestrictions) return state.couponRestrictions;
    const rules = state.couponRules || { products: [], categories: [], subcategories: [] };
    const catalog = [state.baseProduct, state.variantProduct, ...Object.values(state.products || {})]
      .filter(Boolean);
    const eligible = [...new Set(
      catalog
        .filter((product) => productIds.includes(product.id))
        .filter((product) =>
          rules.products.includes(product.id) ||
          rules.categories.includes(product.category_id) ||
          rules.subcategories.includes(product.subcategory_id))
        .map((product) => product.id),
    )];
    return {
      product_rules: rules.products.length,
      category_rules: rules.categories.length,
      subcategory_rules: rules.subcategories.length,
      eligible_product_ids: eligible,
    };
  },
  async lockCustomerCheckout() {},
  async lockGuestCheckout() {},
  async isGuestOrderTokenRevoked(tokenHash) {
    return state.revokedGuestTokenHash === tokenHash;
  },
  async getExpiredPendingOrderForFingerprint() {
    return null;
  },
  async getExpiredPendingGuestOrder() {
    return null;
  },
  async findCheckoutOrder(_userId, fingerprint) {
    return state.order?.checkout_fingerprint === fingerprint ? state.order : null;
  },
  async findGuestOrderByTokenHash(tokenHash) {
    return state.order?.is_guest_order && state.guestTokenHash === tokenHash
      ? state.order
      : null;
  },
  async getPendingOrderIdForFingerprint() {
    return state.pendingOrderId || null;
  },
  async getPendingGuestOrderId(tokenHash) {
    state.lastGuestTokenHash = tokenHash;
    return state.pendingOrderId || null;
  },
  async createOrder(input) {
    state.createdOrderInput = input;
    state.events.push("order-created");
    state.order = {
      id: "sgs-order-1",
      order_number: "SGS-100001",
      created_at: new Date().toISOString(),
      subtotal: input.subtotal,
      discount: input.discount,
      shipping_amount: input.shipping,
      shipping_service: input.shippingService,
      shipping_carrier: input.shippingCarrier,
      shipping_service_name: input.shippingServiceName,
      package_weight_grams: input.packageWeightGrams,
      delivery_method: input.deliveryMethod,
      tax_amount: input.tax,
      total_amount: input.total,
      payment_status: "PENDING",
      shipping_status: input.shippingStatus || "ORDER_PLACED",
      reconciliation_status: "NONE",
      user_id: input.userId,
      guest_name: input.guestName,
      guest_mobile: input.guestMobile,
      is_guest_order: input.isGuestOrder,
      checkout_fingerprint: input.checkoutFingerprint,
      reservation_expires_at: input.reservationExpiresAt,
    };
    return state.order;
  },
  async insertOrderStatusHistory(event) {
    state.events.push(`status-${event.status}`);
  },
  async createGuestOrderAccess(orderId, tokenHash) {
    assert.equal(state.order.id, orderId);
    state.guestTokenHash = tokenHash;
  },
  async createOrderItems(orderId, items) {
    state.events.push("items-created");
    return items.map((item, index) => ({
      id: `item-${index + 1}`,
      order_id: orderId,
      product_id: item.productId,
      variant_id: item.variantId,
      product_name: item.name,
      variant_name: item.variantName,
      quantity: item.quantity,
    }));
  },
  async reserveInventory(_orderId, items) {
    state.events.push("inventory-reserved");
    if (state.inventoryFailure) {
      const item = items[0];
      const error = new Error("Inventory changed during checkout. Please review your cart.");
      error.statusCode = 409;
      error.errors = [{
        field: "items",
        code: "OUT_OF_STOCK",
        product_id: item.product_id,
        variant_id: item.variant_id,
        product_name: item.product_name,
        variant_name: item.variant_name,
        requested_quantity: item.quantity,
        available_quantity: 0,
      }];
      throw error;
    }
    state.reservationMade = true;
  },
  async reserveCouponUsage() {
    state.events.push("coupon-reserved");
  },
  async createPaymentAttempt(orderId, attemptNumber, amount) {
    state.events.push("attempt-created");
    const attempt = {
      id: `payment-record-${attemptNumber}`,
      order_id: orderId,
      attempt_number: attemptNumber,
      amount,
      currency: "INR",
      status: "PENDING",
      created_at: new Date().toISOString(),
      user_id: state.order?.user_id ?? "customer-1",
      payment_status: "PENDING",
    };
    state.payments.push(attempt);
    state.payment = attempt;
    return attempt;
  },
  async getLatestPaymentAttempt() {
    return state.payment || null;
  },
  async hasActiveReservations() {
    return state.reservationMade;
  },
  async linkRazorpayOrder(paymentId, razorpayOrderId) {
    const attempt = state.payments.find((item) => item.id === paymentId);
    attempt.razorpay_order_id = razorpayOrderId;
    return attempt;
  },
  async markPaymentAttemptState(paymentId, status, failureCode) {
    const attempt = state.payments.find((item) => item.id === paymentId);
    attempt.status = status;
    attempt.failure_code = failureCode;
  },
  async lockOrder(orderId) {
    return state.order?.id === orderId ? state.order : null;
  },
  async getPaymentByRazorpayOrder(razorpayOrderId) {
    const attempt = state.payments.find(
      (item) => item.razorpay_order_id === razorpayOrderId,
    );
    return attempt
      ? {
          ...attempt,
          total_amount: state.order?.total_amount,
          user_id:
            state.order?.user_id === undefined
              ? "customer-1"
              : state.order.user_id,
          is_guest_order: state.order?.is_guest_order || false,
          guest_access_token_hash: state.guestTokenHash,
        }
      : null;
  },
  async finalizeCapturedPayment(input) {
    const attempt = state.payments.find((item) => item.id === input.paymentId);
    if (attempt.status === "CAPTURED" && attempt.razorpay_payment_id === input.razorpayPaymentId) {
      return state.order;
    }
    attempt.status = "CAPTURED";
    attempt.razorpay_payment_id = input.razorpayPaymentId;
    attempt.gateway_amount_paise = input.amountPaise;
    state.captured += 1;
    if (!input.amountMatches) {
      attempt.refund_status = "REQUIRED";
      state.order.payment_status = "RECONCILIATION_REQUIRED";
      state.order.reconciliation_status = "PAYMENT_MISMATCH_REFUND_REQUIRED";
    } else {
      state.order.payment_status = "PAID";
      state.order.shipping_status = "CONFIRMED";
    }
    return state.order;
  },
  async markPaymentFailed(paymentId) {
    const attempt = state.payments.find((item) => item.id === paymentId);
    if (attempt.status !== "CAPTURED") {
      state.failed += 1;
      attempt.status = "FAILED";
    }
  },
  async insertWebhookEvent(eventId) {
    if (state.webhookEvents.has(eventId)) return false;
    state.webhookEvents.add(eventId);
    return true;
  },
  async getOrderById() {
    return state.order;
  },
  async getGuestOrderById(orderId, tokenHash) {
    return state.order?.id === orderId &&
      state.order.is_guest_order &&
      state.guestTokenHash === tokenHash
      ? state.order
      : null;
  },
  async getExpiredPendingOrders() {
    return state.expiredOrderIds.map((id) => ({ id }));
  },
  async expirePendingOrder(orderId) {
    if (state.order?.id !== orderId || state.order.payment_status !== "PENDING") return false;
    state.order.payment_status = "EXPIRED";
    state.order.shipping_status = "CANCELLED";
    state.reservationMade = false;
    state.expired += 1;
    return true;
  },
  async recordManualRefund(_orderId, paymentId, refundId) {
    const attempt = state.payments.find((item) => item.id === paymentId);
    attempt.refund_status = "REFUNDED";
    attempt.refund_id = refundId;
    return { refund_id: refundId, status: "REFUNDED" };
  },
};

const razorpay = {
  orders: {
    async create(request) {
      state.events.push("provider-order-created");
      state.razorpayOrderRequest = request;
      if (state.providerFailure) throw Object.assign(new Error("provider unavailable"), { code: "UPSTREAM" });
      state.providerOrderCount += 1;
      return { id: `order_test_${state.providerOrderCount}` };
    },
  },
  payments: {
    async fetch() {
      state.fetches += 1;
      return state.gatewayPayment;
    },
  },
};

function mockModule(modulePath, exports) {
  const resolvedPath = require.resolve(modulePath);
  const mockedModule = new Module(resolvedPath, module);
  mockedModule.filename = resolvedPath;
  mockedModule.loaded = true;
  mockedModule.exports = exports;
  require.cache[resolvedPath] = mockedModule;
}

mockModule("../src/config/database", pool);
mockModule("../src/config/razorpay", { razorpay, isConfigured: true });
mockModule("../src/repositories/orderRepository", repository);
mockModule("../src/repositories/orderTrackingRepository", {
  async getTrackingDetails() {
    return { timeline: [], shipment: null, tracking_events: [] };
  },
});

const orderService = require("../src/services/orderService");
const { clearDelhiveryQuoteCache } = require("../src/services/delhiveryQuoteService");
const diagnosticsRepository = require("../src/repositories/delhiveryDiagnosticsRepository");

function signatureFor(orderId, paymentId) {
  return createHmac("sha256", env.razorpayKeySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function webhookRequest(event) {
  const rawBody = Buffer.from(JSON.stringify(event));
  const signature = createHmac("sha256", env.razorpayWebhookSecret)
    .update(rawBody)
    .digest("hex");
  return { rawBody, signature };
}

const checkoutInput = {
  items: [{ slug: "test-product", quantity: 1 }],
  address_id: "address-1",
  delivery_service: "RAPIDO_LOCAL",
};
const guestAccessToken = "a".repeat(64);
const guestCheckoutInput = {
  items: [{ slug: "test-product", quantity: 1 }],
  delivery_service: "RAPIDO_LOCAL",
  guest: { name: "Guest Customer", mobile: "+919876543210" },
  guest_access_token: guestAccessToken,
  address: {
    recipient_name: "Guest Customer",
    mobile: "+919876543210",
    address_line_1: "1 Test Street",
    address_line_2: "",
    city: "Kamareddy",
    state: "Telangana",
    postal_code: "123456",
    country: "India",
  },
};

beforeEach(() => {
  env.razorpayWebhookSecret = "unit-test-webhook-secret";
  env.paymentReservationTtlMinutes = 20;
  env.rapidoLocalServiceablePincodes = ["123456", "503111"];
  // Never pick up real carrier settings from a developer's .env.
  Object.assign(env, {
    delhiveryEnvironment: undefined,
    delhiveryApiBaseUrl: undefined,
    delhiveryApiToken: undefined,
    delhiveryPickupLocation: undefined,
    delhiveryOriginPincode: undefined,
    delhiveryWebhookToken: undefined,
    delhiveryRateCacheTtlSeconds: 120,
  });
  clearDelhiveryQuoteCache();
  Object.assign(state, {
    order: null,
    createdOrderInput: null,
    guestTokenHash: null,
    revokedGuestTokenHash: null,
    payments: [],
    payment: null,
    baseProduct: {
      id: "product-1",
      name: "Test product",
      sku: "TEST-1",
      price: "1499.00",
      rapido_local_delivery_price: "0.00",
      stock: 5,
      active: true,
    },
    variantProduct: {
      id: "product-1",
      name: "Test product",
      sku: "TEST-1",
      price: "20.00",
      stock: 5,
      active: true,
      variant_id: "10000000-0000-4000-8000-000000000001",
      variant_name: "Small",
      variant_sku: "TEST-1-S",
      variant_price: "20.00",
      variant_stock: 5,
      variant_active: true,
    },
    products: {},
    coupon: {
      id: "coupon-1",
      code: "ONCE",
      minimum_order_amount: "0",
      per_customer_limit: 1,
      usage_limit: 1,
      discount_type: "fixed",
      discount_value: "5.00",
      maximum_discount: null,
    },
    couponUsageCounts: { customer_count: 0, total_count: 0 },
    firstOrderCount: 0,
    couponRestrictions: null,
    couponRules: null,
    pendingOrderId: null,
    lastProductLookup: null,
    lastGuestTokenHash: null,
    events: [],
    reservationMade: false,
    inventoryFailure: false,
    lastCouponUsageGuestMobile: null,
    providerFailure: false,
    providerOrderCount: 0,
    razorpayOrderRequest: null,
    captured: 0,
    failed: 0,
    fetches: 0,
    webhookEvents: new Set(),
    expiredOrderIds: [],
    expired: 0,
    commits: 0,
    rollbacks: 0,
  });
});

test("checkout quote uses the database product and rejects missing variants", async () => {
  const quote = await orderService.buildQuote("customer-1", checkoutInput);
  assert.equal(quote.items[0].variantId, null);
  assert.equal(quote.items[0].unitPrice, "1499.00");

  await assert.rejects(
    orderService.buildQuote("customer-1", {
      ...checkoutInput,
      items: [{ slug: "test-product", variant: "not-a-variant", quantity: 1 }],
    }),
    (error) => error.statusCode === 409,
  );
});

test("shipment weight multiplies a single stored product weight by quantity", async () => {
  state.baseProduct.weight = 250;
  state.baseProduct.weight_unit = "g";

  const singleUnit = await orderService.buildQuote("customer-1", checkoutInput);
  const multipleUnits = await orderService.buildQuote("customer-1", {
    ...checkoutInput,
    items: [{ slug: "test-product", quantity: 3 }],
  });

  assert.equal(singleUnit.shipmentWeightGrams, 250);
  assert.equal(multipleUnits.shipmentWeightGrams, 750);
});

test("mixed-category shipment weights include every product and persist the total", async () => {
  state.baseProduct.weight = 250;
  state.baseProduct.weight_unit = "g";
  state.baseProduct.category_id = "category-a";
  state.products["product-b"] = {
    id: "product-b-id",
    name: "Product B",
    price: "100.00",
    rapido_local_delivery_price: "0.00",
    stock: 10,
    active: true,
    category_id: "category-b",
    subcategory_id: "subcategory-b",
    weight: "100",
    weight_unit: "g",
  };
  state.products["product-c"] = {
    id: "product-c-id",
    name: "Product C",
    price: "200.00",
    rapido_local_delivery_price: "0.00",
    stock: 10,
    active: true,
    category_id: "category-c",
    subcategory_id: "subcategory-c",
    weight: "0.5",
    weight_unit: "kg",
  };

  const input = {
    ...checkoutInput,
    items: [
      { slug: "test-product", quantity: 2 },
      { slug: "product-b", quantity: 3 },
      { slug: "product-c", quantity: 1 },
    ],
  };
  const quote = await orderService.buildQuote("customer-1", input);

  assert.deepEqual(
    quote.items.map((item) => item.shipmentWeightGrams),
    [500, 300, 500],
  );
  assert.equal(quote.shipmentWeightGrams, 1300);

  await orderService.createCustomerOrder("customer-1", input);
  assert.equal(state.createdOrderInput.packageWeightGrams, 1300);
});

test("variant shipment weight inherits its parent product weight", async () => {
  state.baseProduct.weight = "0.25";
  state.baseProduct.weight_unit = "kg";
  state.variantProduct.weight = state.baseProduct.weight;
  state.variantProduct.weight_unit = state.baseProduct.weight_unit;

  const quote = await orderService.buildQuote("customer-1", {
    ...checkoutInput,
    items: [{
      slug: "test-product",
      variant_id: state.variantProduct.variant_id,
      quantity: 2,
    }],
  });

  assert.equal(quote.items[0].variantId, state.variantProduct.variant_id);
  assert.equal(quote.items[0].shipmentWeightGrams, 500);
  assert.equal(quote.shipmentWeightGrams, 500);
});

test("missing and invalid product weights produce no shipment weight", async () => {
  for (const [weight, weightUnit] of [
    [null, null],
    ["invalid", "g"],
    [0, "g"],
  ]) {
    state.baseProduct.weight = weight;
    state.baseProduct.weight_unit = weightUnit;
    const quote = await orderService.buildQuote("customer-1", checkoutInput);

    assert.equal(quote.items[0].shipmentWeightGrams, null);
    assert.equal(quote.shipmentWeightGrams, null);
    assert.ok(
      quote.deliveryOptions
        .filter((option) => option.carrier === "DELHIVERY" || option.carrier === "DTDC")
        .every((option) => !option.available),
    );
  }
});

test("checkout requires a selected variant for products with variants", async () => {
  state.baseProduct.has_variants = true;

  await assert.rejects(
    orderService.buildQuote("customer-1", checkoutInput),
    (error) =>
      error.statusCode === 409 &&
      error.errors[0].code === "VARIANT_REQUIRED" &&
      error.errors[0].product_name === "Test product",
  );
});

test("checkout resolves and quotes the exact selected variant ID", async () => {
  const variantId = state.variantProduct.variant_id;
  const quote = await orderService.buildQuote("customer-1", {
    ...checkoutInput,
    items: [{
      slug: "test-product",
      variant: "Small",
      variant_id: variantId,
      quantity: 2,
    }],
  });

  assert.equal(quote.items[0].variantId, variantId);
  assert.equal(quote.items[0].unitPrice, "20.00");
  assert.equal(state.lastProductLookup.variantId, variantId);
});

test("checkout quote uses stock remaining after active reservations", async () => {
  state.baseProduct.available_stock = 1;
  await assert.rejects(
    orderService.buildQuote("customer-1", {
      ...checkoutInput,
      items: [{ slug: "test-product", quantity: 2 }],
    }),
    (error) => error.statusCode === 409,
  );
});

test("a checkout quote excludes its own active reservation when retrying", async () => {
  state.pendingOrderId = "pending-order-1";
  await orderService.buildQuote("customer-1", checkoutInput);
  assert.equal(state.lastProductLookup.excludeOrderId, "pending-order-1");

  await orderService.buildQuote(null, {
    ...guestCheckoutInput,
    guest_access_token: guestAccessToken,
  });
  assert.equal(state.lastProductLookup.excludeOrderId, "pending-order-1");
  assert.equal(
    state.lastGuestTokenHash,
    createHash("sha256").update(guestAccessToken).digest("hex"),
  );
});

test("guest quote totals use database prices, quantities, and the delivery pincode", async () => {
  state.products["second-product"] = {
    id: "product-2",
    name: "Second product",
    sku: "TEST-2",
    price: "250.00",
    stock: 3,
    active: true,
  };
  const quote = await orderService.buildQuote(null, {
    items: [
      { slug: "test-product", quantity: 2, price: "0.01" },
      { slug: "second-product", quantity: 1, price: "999999.00" },
    ],
    delivery_pincode: "503111",
  });

  assert.equal(quote.address.postal_code, "503111");
  assert.equal(quote.subtotal, "3248.00");
  assert.equal(quote.discount, "0.00");
  assert.equal(quote.shipping, null);
  assert.equal(quote.total, null);
  assert.deepEqual(
    quote.items.map((item) => item.lineTotal),
    ["2998.00", "250.00"],
  );
});

test("checkout ignores customer-supplied shipping charges and calculates them server-side", async () => {
  state.baseProduct.price = "500.00";
  const quote = await orderService.buildQuote(null, {
    ...guestCheckoutInput,
    shipping: "0.01",
    shipping_amount: "0.01",
    shipping_charge: "0.01",
  });

  assert.equal(quote.shipping, "0.00");
  assert.equal(quote.total, "500.00");
});

test("checkout converts each product weight and multiplies by quantity for DTDC quoting", async () => {
  state.baseProduct.weight = "0.125";
  state.baseProduct.weight_unit = "kg";
  state.products["second-product"] = {
    id: "product-2",
    name: "Second product",
    sku: "TEST-2",
    price: "250.00",
    stock: 3,
    active: true,
    weight: "300",
    weight_unit: "g",
  };

  const quote = await orderService.buildQuote(null, {
    items: [
      { slug: "test-product", quantity: 2 },
      { slug: "second-product", quantity: 1 },
    ],
    delivery_pincode: "503111",
  });

  assert.equal(quote.shipmentWeightGrams, 550);
  assert.ok(quote.dtdcServices.every((service) => !service.available));
});

test("delivery quotes expose three services and keep unconfigured carriers unavailable", async () => {
  const quote = await orderService.buildQuote(null, {
    ...guestCheckoutInput,
    delivery_service: undefined,
  });

  assert.deepEqual(
    quote.deliveryOptions.map(({ service }) => service),
    ["DELHIVERY_SURFACE", "DTDC_STANDARD", "RAPIDO_LOCAL"],
  );
  assert.ok(quote.deliveryOptions.slice(0, 2).every((option) => !option.available));
  assert.equal(quote.deliveryOptions[2].available, true);
  assert.equal(quote.shipping, null);
  assert.equal(quote.total, null);
});

test("Rapido quote sums configured per-product prices times quantities", async () => {
  state.baseProduct.price = "10.00";
  state.baseProduct.rapido_local_delivery_price = "3.25";
  state.products["second-product"] = {
    id: "product-2",
    name: "Second product",
    sku: "TEST-2",
    price: "20.00",
    rapido_local_delivery_price: "1.50",
    stock: 5,
    active: true,
  };
  const quote = await orderService.buildQuote(null, {
    ...guestCheckoutInput,
    items: [
      { slug: "test-product", quantity: 2 },
      { slug: "second-product", quantity: 3 },
    ],
  });

  assert.equal(quote.shipping, "11.00");
  assert.equal(quote.total, "91.00");
  assert.equal(quote.selectedDeliveryService, "RAPIDO_LOCAL");
  assert.equal(quote.shippingCarrier, "RAPIDO");
  assert.equal(quote.deliveryMethod, "LOCAL_MANUAL");
  assert.ok(new Date(quote.quoteExpiresAt).getTime() > Date.now());
});

test("Rapido accepts an explicit zero price as free local delivery", async () => {
  const quote = await orderService.buildQuote(null, guestCheckoutInput);

  assert.equal(quote.deliveryOptions[2].available, true);
  assert.equal(quote.deliveryOptions[2].amount, "0.00");
  assert.equal(quote.selectedDeliveryService, "RAPIDO_LOCAL");
  assert.equal(quote.shipping, "0.00");
  assert.equal(quote.total, quote.subtotal);
});

test("Rapido variants use the parent product price for each ordered unit", async () => {
  state.baseProduct.rapido_local_delivery_price = "4.75";
  state.variantProduct.rapido_local_delivery_price = "4.75";
  const quote = await orderService.buildQuote(null, {
    ...guestCheckoutInput,
    items: [
      {
        slug: "test-product",
        variant_id: state.variantProduct.variant_id,
        quantity: 2,
      },
    ],
  });

  assert.equal(quote.items[0].variantId, state.variantProduct.variant_id);
  assert.equal(quote.deliveryOptions[2].available, true);
  assert.equal(quote.deliveryOptions[2].amount, "9.50");
  assert.equal(quote.shipping, "9.50");
});

test("Rapido is unavailable outside the exact configured pincode allowlist", async () => {
  env.rapidoLocalServiceablePincodes = ["503111"];
  const quote = await orderService.buildQuote(null, {
    ...guestCheckoutInput,
    address: {
      ...guestCheckoutInput.address,
      postal_code: "123456",
    },
  });

  assert.equal(quote.deliveryOptions[2].available, false);
  assert.match(quote.deliveryOptions[2].reason, /not configured for this pincode/i);
  assert.equal(quote.selectedDeliveryService, null);
});

test("Rapido requires a configured price for every product", async () => {
  state.baseProduct.rapido_local_delivery_price = null;
  const quote = await orderService.buildQuote(null, guestCheckoutInput);

  assert.equal(quote.deliveryOptions[2].available, false);
  assert.match(quote.deliveryOptions[2].reason, /price is not configured/i);
  assert.equal(quote.selectedDeliveryService, null);
});

test("guest quote rejects invalid delivery pincodes and unavailable stock", async () => {
  await assert.rejects(
    orderService.buildQuote(null, {
      items: [{ slug: "test-product", quantity: 1 }],
      delivery_pincode: "50311",
    }),
    (error) => error.statusCode === 400,
  );
  await assert.rejects(
    orderService.buildQuote(null, {
      items: [{ slug: "test-product", quantity: 6 }],
      delivery_pincode: "503111",
    }),
    (error) => error.statusCode === 409,
  );
});

test("guest quote validates coupons and applies backend-calculated discounts", async () => {
  const quote = await orderService.buildQuote(null, {
    items: [{ slug: "test-product", quantity: 1 }],
    guest: { name: "Guest Customer", mobile: "+919876543210" },
    delivery_pincode: "503111",
    delivery_service: "RAPIDO_LOCAL",
    coupon_code: "ONCE",
  });
  assert.equal(quote.discount, "5.00");
  assert.equal(quote.total, "1494.00");
  assert.equal(state.lastCouponUsageGuestMobile, "+919876543210");

  state.coupon = null;
  await assert.rejects(
    orderService.buildQuote(null, {
      items: [{ slug: "test-product", quantity: 1 }],
      delivery_pincode: "503111",
      coupon_code: "INVALID",
    }),
    (error) => error.statusCode === 400,
  );
});

test("guest coupon limits are counted by the guest contact number", async () => {
  state.couponUsageCounts = { customer_count: 1, total_count: 1 };
  await assert.rejects(
    orderService.buildQuote(null, {
      items: [{ slug: "test-product", quantity: 1 }],
      guest: { name: "Guest Customer", mobile: "+919876543210" },
      delivery_pincode: "503111",
      coupon_code: "ONCE",
    }),
    (error) => error.statusCode === 409,
  );
  assert.equal(state.lastCouponUsageGuestMobile, "+919876543210");
});

test("percentage coupons enforce caps and backend-calculated totals", async () => {
  state.coupon = {
    id: "coupon-percent",
    code: "PERCENT",
    minimum_order_amount: "1000",
    maximum_order_amount: "2000",
    per_customer_limit: 1,
    usage_limit: null,
    discount_type: "percentage",
    discount_value: "20",
    maximum_discount: "200",
    first_order_only: false,
    free_shipping: false,
  };
  const quote = await orderService.buildQuote(null, {
    items: [{ slug: "test-product", quantity: 1 }],
    guest: { name: "Guest Customer", mobile: "+919876543210" },
    delivery_pincode: "503111",
    delivery_service: "RAPIDO_LOCAL",
    coupon_code: "PERCENT",
  });
  assert.equal(quote.discount, "200.00");
  assert.equal(quote.total, "1299.00");

  state.coupon.minimum_order_amount = "2000";
  await assert.rejects(
    orderService.buildQuote(null, {
      items: [{ slug: "test-product", quantity: 1 }],
      delivery_pincode: "503111",
      coupon_code: "PERCENT",
    }),
    (error) => error.statusCode === 400,
  );

  state.coupon.minimum_order_amount = "1000";
  state.coupon.maximum_order_amount = "100";
  await assert.rejects(
    orderService.buildQuote(null, {
      items: [{ slug: "test-product", quantity: 1 }],
      delivery_pincode: "503111",
      coupon_code: "PERCENT",
    }),
    (error) => error.statusCode === 400,
  );
});

test("first-order and applicable-product coupon restrictions are enforced", async () => {
  state.coupon = {
    id: "coupon-restricted",
    code: "FIRST",
    minimum_order_amount: "0",
    maximum_order_amount: null,
    per_customer_limit: 1,
    usage_limit: null,
    discount_type: "fixed",
    discount_value: "25",
    maximum_discount: null,
    first_order_only: true,
    free_shipping: false,
  };
  state.firstOrderCount = 1;
  await assert.rejects(
    orderService.buildQuote("customer-1", {
      items: [{ slug: "test-product", quantity: 1 }],
      address_id: "address-1",
      coupon_code: "FIRST",
    }),
    (error) => error.statusCode === 409,
  );

  state.firstOrderCount = 0;
  state.couponRules = { products: ["some-other-product"], categories: [], subcategories: [] };
  await assert.rejects(
    orderService.buildQuote("customer-1", {
      items: [{ slug: "test-product", quantity: 1 }],
      address_id: "address-1",
      coupon_code: "FIRST",
    }),
    (error) => error.statusCode === 400,
  );
});

test("free shipping reduces only shipping and keeps coupon removal/reapplication secure", async () => {
  state.coupon = {
    id: "coupon-free",
    code: "FREESHIP",
    minimum_order_amount: "0",
    maximum_order_amount: null,
    per_customer_limit: 1,
    usage_limit: null,
    discount_type: "fixed",
    discount_value: "10",
    maximum_discount: null,
    first_order_only: false,
    free_shipping: true,
  };
  state.baseProduct.rapido_local_delivery_price = "75.00";
  const applied = await orderService.buildQuote(null, {
    items: [{ slug: "test-product", quantity: 1 }],
    guest: { name: "Guest Customer", mobile: "+919876543210" },
    delivery_pincode: "503111",
    delivery_service: "RAPIDO_LOCAL",
    coupon_code: "FREESHIP",
  });
  assert.equal(applied.discount, "10.00");
  assert.equal(applied.shipping, "0.00");
  assert.equal(applied.total, "1489.00");
  assert.equal(
    applied.deliveryOptions.find((option) => option.service === "RAPIDO_LOCAL").amount,
    "0.00",
  );

  state.coupon = null;
  const removed = await orderService.buildQuote(null, {
    items: [{ slug: "test-product", quantity: 1 }],
    guest: { name: "Guest Customer", mobile: "+919876543210" },
    delivery_pincode: "503111",
    delivery_service: "RAPIDO_LOCAL",
  });
  assert.equal(removed.discount, "0.00");
  assert.equal(removed.shipping, "75.00");
  assert.equal(removed.total, "1574.00");
});

test("checkout reserves inventory and commits before creating the Razorpay order", async () => {
  const result = await orderService.createCustomerOrder("customer-1", {
    ...checkoutInput,
    coupon_code: "ONCE",
  });

  assert.equal(state.razorpayOrderRequest.amount, 149400);
  assert.equal(result.razorpay.orderId, "order_test_1");
  assert.equal(result.order.id, "sgs-order-1");
  assert.ok(state.events.indexOf("inventory-reserved") < state.events.indexOf("provider-order-created"));
  assert.ok(state.events.indexOf("coupon-reserved") < state.events.indexOf("provider-order-created"));
  assert.ok(state.events.indexOf("attempt-created") < state.events.indexOf("provider-order-created"));
  assert.ok(state.events.indexOf("transaction-committed") < state.events.indexOf("provider-order-created"));
  assert.equal(state.commits, 2);
  assert.ok(state.events.includes("status-ORDER_PLACED"));
  assert.equal(state.createdOrderInput.shippingCarrier, "RAPIDO");
  assert.equal(state.createdOrderInput.shippingService, "RAPIDO_LOCAL");
  assert.equal(state.createdOrderInput.shippingServiceName, "Local Kamareddy Delivery");
  assert.equal(state.createdOrderInput.deliveryMethod, "LOCAL_MANUAL");
});

test("order creation requires an available delivery service", async () => {
  await assert.rejects(
    orderService.createCustomerOrder("customer-1", {
      ...checkoutInput,
      delivery_service: undefined,
    }),
    (error) => error.statusCode === 400,
  );
  await assert.rejects(
    orderService.createCustomerOrder("customer-1", {
      ...checkoutInput,
      delivery_service: "DELHIVERY_SURFACE",
    }),
    (error) => error.statusCode === 409,
  );

  assert.equal(state.order, null);
  assert.equal(state.providerOrderCount, 0);
});

test("guest checkout creates an unlinked guest order with a hashed tracking token", async () => {
  const result = await orderService.createGuestOrder(guestCheckoutInput);

  assert.equal(state.order.user_id, null);
  assert.equal(state.order.is_guest_order, true);
  assert.equal(state.order.guest_name, "Guest Customer");
  assert.equal(state.order.guest_mobile, "+919876543210");
  assert.equal(state.order.payment_status, "PENDING");
  assert.equal(
    state.guestTokenHash,
    createHash("sha256").update(guestAccessToken).digest("hex"),
  );
  assert.equal(result.order.id, state.order.id);
  assert.equal("guest_access_token" in result, false);
});

test("revoked guest checkout tokens cannot be reused to create orders", async () => {
  state.revokedGuestTokenHash = createHash("sha256")
    .update(guestAccessToken)
    .digest("hex");

  await assert.rejects(
    orderService.createGuestOrder(guestCheckoutInput),
    (error) =>
      error.statusCode === 409 &&
      error.message === "This guest order session is no longer active.",
  );

  assert.equal(state.order, null);
  assert.equal(state.providerOrderCount, 0);
  assert.equal(state.createdOrderInput, null);
});

test("duplicate guest order requests reuse the existing pending Razorpay order", async () => {
  const first = await orderService.createGuestOrder(guestCheckoutInput);
  const second = await orderService.createGuestOrder(guestCheckoutInput);

  assert.equal(first.order.id, second.order.id);
  assert.equal(first.razorpay.orderId, second.razorpay.orderId);
  assert.equal(state.providerOrderCount, 1);
  assert.equal(state.events.filter((event) => event === "order-created").length, 1);
});

test("guest order creation rolls back with structured details when stock changes after quote", async () => {
  state.inventoryFailure = true;
  await assert.rejects(
    orderService.createGuestOrder(guestCheckoutInput),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.errors[0].product_id, "product-1");
      assert.equal(error.errors[0].requested_quantity, 1);
      assert.equal(error.errors[0].available_quantity, 0);
      return /Inventory changed during checkout/.test(error.message);
    },
  );

  assert.equal(state.rollbacks, 1);
  assert.equal(state.commits, 0);
  assert.equal(state.providerOrderCount, 0);
});

test("guest checkout returns structured errors for unavailable and insufficient cart items", async () => {
  state.products["sold-out"] = {
    ...state.baseProduct,
    id: "product-sold-out",
    slug: "sold-out",
    stock: 0,
    available_stock: 0,
  };
  state.products["deleted-product"] = null;
  state.variantProduct.variant_stock = 1;
  state.variantProduct.variant_available_stock = 1;

  await assert.rejects(
    orderService.createGuestOrder({
      ...guestCheckoutInput,
      items: [
        { slug: "sold-out", quantity: 1 },
        {
          slug: "test-product",
          variant: "Small",
          variant_id: "10000000-0000-4000-8000-000000000001",
          quantity: 2,
        },
        { slug: "deleted-product", quantity: 1 },
      ],
    }),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.deepEqual(
        error.errors.map((item) => item.code),
        ["OUT_OF_STOCK", "INSUFFICIENT_STOCK", "PRODUCT_UNAVAILABLE"],
      );
      assert.equal(error.errors[0].product_id, "product-sold-out");
      assert.equal(error.errors[1].variant_id, state.variantProduct.variant_id);
      assert.equal(error.errors[1].requested_quantity, 2);
      assert.equal(error.errors[1].available_quantity, 1);
      assert.equal(error.errors[2].product_slug, "deleted-product");
      return true;
    },
  );

  assert.equal(state.rollbacks, 1);
  assert.equal(state.events.includes("order-created"), false);
  assert.equal(state.providerOrderCount, 0);
});

test("guest order access requires the order-specific token", async () => {
  await orderService.createGuestOrder(guestCheckoutInput);

  await assert.rejects(
    orderService.getGuestOrder("sgs-order-1", "b".repeat(64)),
    (error) => error.statusCode === 404,
  );
  assert.equal(
    (await orderService.getGuestOrder("sgs-order-1", guestAccessToken)).id,
    "sgs-order-1",
  );
});

test("guest payment verification rejects another order token", async () => {
  await orderService.createGuestOrder(guestCheckoutInput);
  const input = {
    razorpay_order_id: "order_test_1",
    razorpay_payment_id: "pay_test_guest",
  };
  input.razorpay_signature = signatureFor(
    input.razorpay_order_id,
    input.razorpay_payment_id,
  );

  await assert.rejects(
    orderService.verifyGuestPayment("b".repeat(64), input),
    (error) => error.statusCode === 403,
  );
  await assert.rejects(
    orderService.verifyCustomerPayment("customer-1", input),
    (error) => error.statusCode === 403,
  );
  assert.equal(state.fetches, 0);
});

test("the matching guest order token can verify payment and view its order", async () => {
  await orderService.createGuestOrder(guestCheckoutInput);
  const input = {
    razorpay_order_id: "order_test_1",
    razorpay_payment_id: "pay_test_guest",
  };
  input.razorpay_signature = signatureFor(
    input.razorpay_order_id,
    input.razorpay_payment_id,
  );
  state.gatewayPayment = {
    id: "pay_test_guest",
    order_id: "order_test_1",
    amount: 149900,
    currency: "INR",
    status: "captured",
    method: "card",
  };

  const order = await orderService.verifyGuestPayment(
    guestAccessToken,
    input,
  );

  assert.equal(order.id, "sgs-order-1");
  assert.equal(order.payment_status, "PAID");
  assert.equal(state.order.user_id, null);
});

test("checkout enforces coupon usage limits before reserving inventory", async () => {
  state.couponUsageCounts = { customer_count: 0, total_count: 1 };
  await assert.rejects(
    orderService.createCustomerOrder("customer-1", {
      ...checkoutInput,
      coupon_code: "ONCE",
    }),
    (error) => error.statusCode === 409,
  );
  assert.equal(state.reservationMade, false);
  assert.equal(state.providerOrderCount, 0);
});

test("identical checkout retries reuse the existing Razorpay order", async () => {
  const first = await orderService.createCustomerOrder("customer-1", checkoutInput);
  const second = await orderService.createCustomerOrder("customer-1", checkoutInput);

  assert.equal(first.razorpay.orderId, second.razorpay.orderId);
  assert.equal(state.providerOrderCount, 1);
  assert.equal(state.payments.length, 1);
});

test("pending checkout retries reject changed delivery prices before Razorpay reuse", async () => {
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  state.baseProduct.price = "1599.00";

  await assert.rejects(
    orderService.createCustomerOrder("customer-1", checkoutInput),
    (error) =>
      error.statusCode === 409 &&
      /price or delivery details changed/i.test(error.message),
  );
  assert.equal(state.providerOrderCount, 1);
  assert.equal(state.order.total_amount, "1499.00");
});

test("a failed provider attempt can be retried without creating another order or reservation", async () => {
  state.providerFailure = true;
  await assert.rejects(
    orderService.createCustomerOrder("customer-1", checkoutInput),
    (error) => error.statusCode === 502,
  );
  state.providerFailure = false;

  const retry = await orderService.createCustomerOrder("customer-1", checkoutInput);
  assert.equal(retry.razorpay.orderId, "order_test_1");
  assert.equal(state.payments.length, 2);
  assert.equal(state.payments[0].status, "FAILED");
  assert.equal(state.events.filter((event) => event === "inventory-reserved").length, 1);
});

test("verified capture finalizes the inventory reservation exactly once", async () => {
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  const input = {
    razorpay_order_id: "order_test_1",
    razorpay_payment_id: "pay_test_1",
  };
  input.razorpay_signature = signatureFor(input.razorpay_order_id, input.razorpay_payment_id);
  state.gatewayPayment = {
    id: "pay_test_1",
    order_id: "order_test_1",
    amount: 149900,
    currency: "INR",
    status: "captured",
    method: "card",
  };

  await orderService.verifyCustomerPayment("customer-1", input);
  await orderService.verifyCustomerPayment("customer-1", input);

  assert.equal(state.order.payment_status, "PAID");
  assert.equal(state.captured, 1);
  assert.equal(state.fetches, 2);
});

test("captured amount mismatches are recorded for refund reconciliation", async () => {
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  const input = {
    razorpay_order_id: "order_test_1",
    razorpay_payment_id: "pay_test_1",
  };
  input.razorpay_signature = signatureFor(input.razorpay_order_id, input.razorpay_payment_id);
  state.gatewayPayment = {
    id: "pay_test_1",
    order_id: "order_test_1",
    amount: 1,
    currency: "INR",
    status: "captured",
  };

  const order = await orderService.verifyCustomerPayment("customer-1", input);
  assert.equal(order.payment_status, "RECONCILIATION_REQUIRED");
  assert.equal(state.payment.refund_status, "REQUIRED");
});

test("invalid payment signatures are rejected before contacting Razorpay", async () => {
  await assert.rejects(
    orderService.verifyCustomerPayment("customer-1", {
      razorpay_order_id: "order_test_1",
      razorpay_payment_id: "pay_test_1",
      razorpay_signature: "invalid",
    }),
    (error) => error.statusCode === 400,
  );
  assert.equal(state.fetches, 0);
});

test("webhook event IDs make capture processing idempotent and failures cannot downgrade capture", async () => {
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  const capturedEvent = webhookRequest({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_test_1",
          order_id: "order_test_1",
          amount: 149900,
          currency: "INR",
          status: "captured",
        },
      },
    },
  });

  await orderService.handleWebhook(capturedEvent.rawBody, capturedEvent.signature, "event-1");
  await orderService.handleWebhook(capturedEvent.rawBody, capturedEvent.signature, "event-1");
  const failedEvent = webhookRequest({
    event: "payment.failed",
    payload: {
      payment: {
        entity: {
          id: "pay_test_failed",
          order_id: "order_test_1",
          method: "card",
          error_code: "DECLINED",
        },
      },
    },
  });
  await orderService.handleWebhook(failedEvent.rawBody, failedEvent.signature, "event-2");

  assert.equal(state.captured, 1);
  assert.equal(state.failed, 0);
  assert.equal(state.order.payment_status, "PAID");
  assert.equal(state.webhookEvents.size, 2);
});

test("captured webhook amount mismatches are reconciled instead of acknowledged as paid", async () => {
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  const request = webhookRequest({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_test_1",
          order_id: "order_test_1",
          amount: 1,
          currency: "INR",
          status: "captured",
        },
      },
    },
  });

  await orderService.handleWebhook(request.rawBody, request.signature, "event-mismatch");
  assert.equal(state.order.payment_status, "RECONCILIATION_REQUIRED");
  assert.equal(state.payment.refund_status, "REQUIRED");
});

test("expired pending reservations are released by the cleanup service", async () => {
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  state.expiredOrderIds = ["sgs-order-1"];
  const count = await orderService.expirePendingOrders();
  assert.equal(count, 1);
  assert.equal(state.order.payment_status, "EXPIRED");
  assert.equal(state.reservationMade, false);
});

test("admin refund recording requires a valid Razorpay refund ID", async () => {
  await assert.rejects(
    orderService.recordManualRefund("sgs-order-1", "payment-record-1", ""),
    (error) => error.statusCode === 400,
  );
});

test("admin can record a completed Razorpay refund against a captured attempt", async () => {
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  state.payment.status = "CAPTURED";
  state.payment.refund_status = "REQUIRED";
  state.order.payment_status = "RECONCILIATION_REQUIRED";

  const refund = await orderService.recordManualRefund(
    state.order.id,
    state.payment.id,
    "rfnd_test_1",
  );
  assert.equal(refund.status, "REFUNDED");
  assert.equal(state.payment.refund_id, "rfnd_test_1");
});

test("production environment requires live Razorpay credentials and webhook secret", () => {
  const previous = {
    nodeEnv: env.nodeEnv,
    razorpayKeyId: env.razorpayKeyId,
    razorpayKeySecret: env.razorpayKeySecret,
    razorpayWebhookSecret: env.razorpayWebhookSecret,
    paymentReservationTtlMinutes: env.paymentReservationTtlMinutes,
    cookieSecure: env.cookieSecure,
    frontendUrls: env.frontendUrls,
    uploadDir: env.uploadDir,
    uploadDirSetting: process.env.UPLOAD_DIR,
    resendApiKey: env.resendApiKey,
    resendFromEmail: env.resendFromEmail,
  };
  try {
    env.uploadDir = path.join(os.tmpdir(), "sgs-production-uploads-test");
    process.env.UPLOAD_DIR = env.uploadDir;
    Object.assign(env, {
      nodeEnv: "production",
      razorpayKeyId: "rzp_live_unit_test",
      razorpayKeySecret: "unit-test-secret",
      razorpayWebhookSecret: "unit-test-webhook",
      paymentReservationTtlMinutes: 20,
      cookieSecure: true,
      frontendUrls: ["https://store.example.test"],
      resendApiKey: "re_unit_test_key_not_real",
      resendFromEmail: "orders@store.example.test",
    });
    assert.doesNotThrow(() => validateEnvironment({ requireDatabase: false }));
    process.env.UPLOAD_DIR = "./uploads";
    assert.throws(
      () => validateEnvironment({ requireDatabase: false }),
      /Production UPLOAD_DIR must be an absolute persistent directory/,
    );
    process.env.UPLOAD_DIR = path.resolve(__dirname, "..", "uploads");
    env.uploadDir = process.env.UPLOAD_DIR;
    assert.throws(
      () => validateEnvironment({ requireDatabase: false }),
      /Production UPLOAD_DIR must be an absolute persistent directory/,
    );
    env.uploadDir = path.join(os.tmpdir(), "sgs-production-uploads-test");
    process.env.UPLOAD_DIR = env.uploadDir;
    env.razorpayKeyId = "rzp_test_unit_test";
    assert.throws(() => validateEnvironment({ requireDatabase: false }), /live Razorpay key ID/);
    env.razorpayKeyId = "rzp_live_unit_test";
    env.razorpayWebhookSecret = "";
    assert.throws(() => validateEnvironment({ requireDatabase: false }), /WEBHOOK_SECRET/);
  } finally {
    Object.assign(env, previous);
    if (previous.uploadDirSetting === undefined) {
      delete process.env.UPLOAD_DIR;
    } else {
      process.env.UPLOAD_DIR = previous.uploadDirSetting;
    }
  }
});

// --- Eligible-item coupon discount regression tests -------------------------
function mixedCartProducts() {
  state.products = {
    "product-a": { ...state.baseProduct, id: "product-a", slug: "product-a", price: "1000.00", category_id: "cat-1", subcategory_id: "sub-1" },
    "product-b": { ...state.baseProduct, id: "product-b", slug: "product-b", price: "1000.00", category_id: "cat-2", subcategory_id: "sub-2" },
  };
}

function restrictedCoupon(overrides = {}) {
  return {
    id: "coupon-restricted",
    code: "TEST10",
    minimum_order_amount: "0",
    maximum_order_amount: null,
    per_customer_limit: 1,
    usage_limit: null,
    discount_type: "percentage",
    discount_value: "10",
    maximum_discount: null,
    first_order_only: false,
    free_shipping: false,
    ...overrides,
  };
}

function quoteCart(items) {
  return orderService.buildQuote(null, {
    items,
    guest: { name: "Guest Customer", mobile: "+919876543210" },
    delivery_pincode: "503111",
    delivery_service: "RAPIDO_LOCAL",
    coupon_code: "TEST10",
  });
}

const cartAB = [
  { slug: "product-a", quantity: 1 },
  { slug: "product-b", quantity: 1 },
];

test("percentage restricted coupon discounts only the eligible product", async () => {
  mixedCartProducts();
  state.coupon = restrictedCoupon();
  state.couponRules = { products: ["product-a"], categories: [], subcategories: [] };
  const quote = await quoteCart(cartAB);
  assert.equal(quote.subtotal, "2000.00");
  assert.equal(quote.discount, "100.00");
  assert.equal(quote.total, "1900.00");
});

test("fixed restricted coupon is limited to the eligible subtotal", async () => {
  mixedCartProducts();
  state.couponRules = { products: ["product-a"], categories: [], subcategories: [] };
  state.coupon = restrictedCoupon({ discount_type: "fixed", discount_value: "500" });
  assert.equal((await quoteCart(cartAB)).discount, "500.00");
  state.coupon = restrictedCoupon({ discount_type: "fixed", discount_value: "1500" });
  const capped = await quoteCart(cartAB);
  assert.equal(capped.discount, "1000.00");
  assert.equal(capped.total, "1000.00");
});

test("maximum discount cap applies to the eligible-item discount", async () => {
  mixedCartProducts();
  state.couponRules = { products: ["product-a", "product-b"], categories: [], subcategories: [] };
  state.coupon = restrictedCoupon({ discount_value: "20", maximum_discount: "250" });
  const quote = await quoteCart([{ slug: "product-a", quantity: 2 }]);
  assert.equal(quote.subtotal, "2000.00");
  assert.equal(quote.discount, "250.00");
});

test("coupon with no eligible cart items is rejected", async () => {
  mixedCartProducts();
  state.coupon = restrictedCoupon();
  state.couponRules = { products: ["product-z"], categories: ["cat-9"], subcategories: [] };
  await assert.rejects(
    quoteCart(cartAB),
    (error) => error.statusCode === 400 && /not applicable/i.test(error.message),
  );
});

test("unrestricted coupons still discount the whole cart", async () => {
  mixedCartProducts();
  state.coupon = restrictedCoupon();
  state.couponRules = null;
  const quote = await quoteCart(cartAB);
  assert.equal(quote.discount, "200.00");
  assert.equal(quote.total, "1800.00");
});

test("category and subcategory restrictions use database relationships and combine with OR", async () => {
  mixedCartProducts();
  state.coupon = restrictedCoupon();
  state.couponRules = { products: [], categories: ["cat-2"], subcategories: [] };
  assert.equal((await quoteCart(cartAB)).discount, "100.00");
  state.couponRules = { products: [], categories: [], subcategories: ["sub-1"] };
  assert.equal((await quoteCart(cartAB)).discount, "100.00");
  state.couponRules = { products: [], categories: ["cat-1"], subcategories: ["sub-2"] };
  assert.equal((await quoteCart(cartAB)).discount, "200.00");
  state.couponRules = { products: ["product-a"], categories: ["cat-2"], subcategories: [] };
  assert.equal((await quoteCart(cartAB)).discount, "200.00");
});

test("restricted coupons use the selected variant price and quantity", async () => {
  mixedCartProducts();
  state.coupon = restrictedCoupon();
  state.couponRules = { products: ["product-1"], categories: [], subcategories: [] };
  const quote = await quoteCart([
    { slug: "test-product", variant: "Small", variant_id: state.variantProduct.variant_id, quantity: 3 },
    { slug: "product-b", quantity: 1 },
  ]);
  assert.equal(quote.items[0].unitPrice, "20.00");
  assert.equal(quote.subtotal, "1060.00");
  assert.equal(quote.discount, "6.00");
});

test("free shipping keeps the eligible-item discount and zeroes only shipping", async () => {
  mixedCartProducts();
  state.products["product-a"].rapido_local_delivery_price = "50.00";
  state.products["product-b"].rapido_local_delivery_price = "50.00";
  state.coupon = restrictedCoupon({ free_shipping: true });
  state.couponRules = { products: ["product-a"], categories: [], subcategories: [] };
  const quote = await quoteCart(cartAB);
  assert.equal(quote.discount, "100.00");
  assert.equal(quote.shipping, "0.00");
  assert.equal(quote.total, "1900.00");
});

test("percentage coupon values are validated between 0 and 100", () => {
  const base = { code: "PCT", discount_type: "percentage" };
  for (const value of [10, 100]) {
    assert.equal(createCouponSchema.safeParse({ ...base, discount_value: value }).success, true);
  }
  for (const value of [100.01, 0, -5]) {
    assert.equal(createCouponSchema.safeParse({ ...base, discount_value: value }).success, false);
  }
  assert.equal(
    updateCouponSchema.safeParse({ discount_type: "percentage", discount_value: 100.01 }).success,
    false,
  );
  assert.equal(
    updateCouponSchema.safeParse({ discount_type: "percentage", discount_value: 100 }).success,
    true,
  );
  assert.equal(createCouponSchema.safeParse({ code: "FIXED", discount_type: "fixed", discount_value: 500 }).success, true);
});

// Delhivery checkout integration, with the carrier's HTTP API mocked.
function mockDelhivery(t, { total = 65.98 } = {}) {
  const carrier = { total, calls: [], connectedDuringCall: false };
  let connections = 0;
  const connect = pool.connect;
  t.mock.method(pool, "connect", async () => {
    connections += 1;
    const client = await connect();
    return { ...client, release() { connections -= 1; client.release(); } };
  });
  t.mock.method(diagnosticsRepository, "createOperation", async () => null);
  t.mock.method(globalThis, "fetch", async (url) => {
    carrier.calls.push(url);
    if (connections > 0) carrier.connectedDuringCall = true;
    const body = url.pathname.includes("pin-codes")
      ? { delivery_codes: [{ postal_code: { pin: url.searchParams.get("filter_codes"), pre_paid: "Y", remarks: "" } }] }
      : [{ total_amount: carrier.total }];
    return new Response(JSON.stringify(body), { status: 200 });
  });
  Object.assign(env, {
    delhiveryEnvironment: "production",
    delhiveryApiBaseUrl: "https://track.delhivery.com",
    delhiveryApiToken: "unit-test-token-value",
    delhiveryPickupLocation: "Test Warehouse",
    delhiveryOriginPincode: "400001",
  });
  Object.assign(state.baseProduct, { weight: "250", weight_unit: "g" });
  return carrier;
}

const delhiveryInput = () => ({ ...checkoutInput, delivery_service: "DELHIVERY_SURFACE" });

test("checkout quote prices Delhivery from stored weights and ignores client values", async (t) => {
  const carrier = mockDelhivery(t);
  const quote = await orderService.buildQuote("customer-1", {
    ...delhiveryInput(),
    items: [{ slug: "test-product", quantity: 1, weight: 1, price: 1 }],
    shipping: "0.01",
    weight: 1,
  });

  assert.equal(quote.shipping, "65.98");
  assert.equal(quote.shippingCarrier, "DELHIVERY");
  assert.equal(quote.shipmentWeightGrams, 250);
  assert.equal(Math.round(Number(quote.total) * 100), quote.subtotalPaise + 6598);
  const rateUrl = carrier.calls.find((url) => url.pathname.includes("invoice"));
  assert.equal(rateUrl.searchParams.get("cgm"), "250");
});

test("checkout quote names products without a weight and keeps Rapido available", async (t) => {
  const carrier = mockDelhivery(t);
  state.baseProduct.weight = null;
  const quote = await orderService.buildQuote("customer-1", { ...checkoutInput, delivery_service: undefined });

  assert.match(quote.deliveryOptions[0].reason, /^Product weight is missing for: /);
  assert.equal(quote.deliveryOptions[2].available, true);
  assert.equal(carrier.calls.length, 0);
});

test("Delhivery order creation makes no carrier call inside a transaction", async (t) => {
  const carrier = mockDelhivery(t);
  const result = await orderService.createCustomerOrder("customer-1", delhiveryInput());

  assert.equal(carrier.calls.length, 2);
  assert.equal(carrier.connectedDuringCall, false);
  assert.equal(state.createdOrderInput.shippingService, "DELHIVERY_SURFACE");
  assert.equal(state.createdOrderInput.shipping, "65.98");
  assert.equal(state.createdOrderInput.packageWeightGrams, 250);
  assert.equal(result.razorpay.amount, state.razorpayOrderRequest.amount);
});

test("orders for other carriers never call Delhivery", async (t) => {
  const carrier = mockDelhivery(t);
  await orderService.createCustomerOrder("customer-1", checkoutInput);
  assert.equal(carrier.calls.length, 0);
});

test("a pending order is not payable after its Delhivery rate changes", async (t) => {
  const carrier = mockDelhivery(t);
  const first = await orderService.createGuestOrder({ ...guestCheckoutInput, delivery_service: "DELHIVERY_SURFACE" });
  const retry = () => orderService.createGuestOrder({ ...guestCheckoutInput, delivery_service: "DELHIVERY_SURFACE" });

  carrier.total = 90;
  assert.equal((await retry()).razorpay.orderId, first.razorpay.orderId); // still within the TTL
  clearDelhiveryQuoteCache();
  await assert.rejects(retry(), (error) => error.statusCode === 409 && /changed/.test(error.message));
  assert.equal(state.providerOrderCount, 1);
});

test("order creation stops if the weight changes after the rate was fetched", async (t) => {
  mockDelhivery(t);
  const lookup = repository.getProductForCheckout;
  let lookups = 0;
  t.mock.method(repository, "getProductForCheckout", async (...args) => {
    const product = await lookup(...args);
    lookups += 1;
    return lookups > 1 ? { ...product, weight: "900" } : product;
  });

  await assert.rejects(
    orderService.createCustomerOrder("customer-1", delhiveryInput()),
    (error) => error.statusCode === 409 && /could not be confirmed/.test(error.message),
  );
  assert.equal(state.order, null);
  assert.equal(state.providerOrderCount, 0);
});

test("incomplete Delhivery settings leave checkout and the other carriers unchanged", async () => {
  state.baseProduct.weight = 250;
  state.baseProduct.weight_unit = "g";
  const others = (quote) =>
    quote.deliveryOptions.filter((option) => option.carrier !== "DELHIVERY");
  const delhivery = (quote) =>
    quote.deliveryOptions.find((option) => option.carrier === "DELHIVERY");

  const baseline = await orderService.buildQuote("customer-1", checkoutInput);
  const previousNodeEnv = env.nodeEnv;
  Object.assign(env, {
    nodeEnv: "production",
    delhiveryEnvironment: "production",
    delhiveryApiBaseUrl: "https://track.delhivery.com",
    delhiveryApiToken: "unit-test-delhivery-token",
  });
  try {
    const quote = await orderService.buildQuote("customer-1", checkoutInput);
    assert.deepEqual(others(quote), others(baseline));
    assert.equal(quote.total, baseline.total);
    assert.equal(delhivery(quote).available, false);
    assert.ok(others(quote).some((option) => option.carrier === "RAPIDO" && option.available));
    assert.ok(others(quote).some((option) => option.carrier === "DTDC"));

    await assert.rejects(
      orderService.buildQuote(
        "customer-1",
        { ...checkoutInput, delivery_service: "DELHIVERY_SURFACE" },
        undefined,
        { requireDeliveryService: true },
      ),
      { statusCode: 409 },
    );
  } finally {
    env.nodeEnv = previousNodeEnv;
  }
});
