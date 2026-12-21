const assert = require("node:assert/strict");
const test = require("node:test");
const pool = require("../src/config/database");
const orderRepository = require("../src/repositories/orderRepository");

test("persists the selected shipping service with the backend-calculated shipping amount", async () => {
  let captured;
  const client = {
    async query(sql, values) {
      captured = { sql, values };
      return { rows: [{ id: "order-1" }] };
    },
  };

  await orderRepository.createOrder(
    {
      userId: "customer-1",
      address: { postal_code: "400001" },
      subtotal: "500.00",
      discount: "0.00",
      shipping: "145.00",
      tax: "0.00",
      total: "645.00",
      couponId: null,
      checkoutFingerprint: "fingerprint",
      reservationExpiresAt: new Date(Date.now() + 60_000),
      shippingService: "DTDC_STANDARD",
      shippingCarrier: "DTDC",
      shippingServiceName: "Air",
      packageWeightGrams: 1250,
      deliveryMethod: "CARRIER",
    },
    client,
  );

  assert.match(captured.sql, /shipping_service/);
  assert.equal(captured.values[6], "145.00");
  assert.equal(captured.values[14], "DTDC_STANDARD");
  assert.equal(captured.values[15], "DTDC");
  assert.equal(captured.values[16], "Air");
  assert.equal(captured.values[17], 1250);
  assert.equal(captured.values[18], "CARRIER");
});

test("admin invoice lookup uses a parameterized order ID", async () => {
  const originalQuery = pool.query;
  let captured;
  pool.query = async (sql, values) => {
    captured = { sql, values };
    return { rows: [{ id: "order-id", order_number: "SGS-100001" }] };
  };

  try {
    const order = await orderRepository.getAdminOrderById("order-id");

    assert.equal(order.order_number, "SGS-100001");
    assert.match(captured.sql, /WHERE o\.id = \$1/);
    assert.deepEqual(captured.values, ["order-id"]);
  } finally {
    pool.query = originalQuery;
  }
});

function createFinalizeClient({ reservations, stocks }) {
  const state = {
    order: {
      id: "order-1",
      payment_status: "PENDING",
      shipping_status: "PENDING",
      reservation_expires_at: new Date(Date.now() + 60_000),
    },
    payment: {
      id: "payment-1",
      order_id: "order-1",
      status: "PENDING",
      razorpay_payment_id: null,
    },
    reservations: reservations.map((reservation) => ({
      ...reservation,
      order_id: "order-1",
      status: "RESERVED",
      stock_deducted: false,
      is_active: true,
    })),
    stocks: new Map(Object.entries(stocks)),
    transactions: [],
  };
  const client = {
    async query(sql, values = []) {
      if (sql.startsWith("SELECT * FROM orders WHERE id")) {
        return { rows: [state.order] };
      }
      if (sql.startsWith("SELECT * FROM payments WHERE id")) {
        return { rows: [state.payment] };
      }
      if (sql.includes("SET razorpay_payment_id = COALESCE")) {
        Object.assign(state.payment, {
          razorpay_payment_id: values[1],
          status: "CAPTURED",
        });
        return { rows: [] };
      }
      if (sql.includes("FROM inventory_reservations") && sql.includes("FOR UPDATE")) {
        return { rows: state.reservations };
      }
      if (sql.includes("COUNT(*)::INTEGER AS count FROM order_items")) {
        return { rows: [{ count: state.reservations.length }] };
      }
      if (/^SELECT stock FROM (?:products|product_variants)/.test(sql)) {
        return { rows: [{ stock: state.stocks.get(values[0]) }] };
      }
      if (sql.includes("AS reserved_quantity")) {
        const matchingReservations = state.reservations.filter((reservation) =>
          sql.includes("variant_id = $1")
            ? reservation.variant_id === values[0]
            : reservation.product_id === values[0] && !reservation.variant_id,
        );
        return {
          rows: [{
            reserved_quantity: matchingReservations.reduce(
              (total, reservation) => total + reservation.quantity,
              0,
            ),
          }],
        };
      }
      if (/^UPDATE (?:products|product_variants)/.test(sql) && sql.includes("stock = stock -")) {
        const key = values[1];
        const before = state.stocks.get(key);
        const after = before - values[0];
        state.stocks.set(key, after);
        return { rows: [{ stock_before: before, stock_after: after }] };
      }
      if (sql.includes("INSERT INTO inventory_transactions")) {
        state.transactions.push({
          product_id: values[0],
          variant_id: values[1],
          transaction_type: sql.includes("'ORDER_DEDUCTION'") ? "ORDER_DEDUCTION" : "OTHER",
          quantity: values[2],
          stock_before: values[3],
          stock_after: values[4],
          quantity_change: values[5],
          reference_id: values[6],
        });
        return { rows: [] };
      }
      if (sql.includes("SET status = 'COMMITTED', stock_deducted = TRUE")) {
        const reservation = state.reservations.find((item) => item.id === values[0]);
        reservation.status = "COMMITTED";
        reservation.stock_deducted = true;
        return { rows: [{ id: reservation.id }] };
      }
      if (sql.includes("SET status = 'COMMITTED'")) {
        const reservation = state.reservations.find((item) => item.id === values[0]);
        reservation.status = "COMMITTED";
        return { rows: [{ id: reservation.id }] };
      }
      if (sql.includes("UPDATE coupon_usage")) return { rows: [] };
      if (sql.includes("SET payment_status = 'PAID'")) {
        state.order.payment_status = "PAID";
        state.order.shipping_status = "CONFIRMED";
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO order_status_history")) {
        return { rows: [{ id: "history-1" }] };
      }
      throw new Error(`Unexpected query in finalization test: ${sql}`);
    },
  };
  return { client, state };
}

test("linkRazorpayOrder returns the newly persisted gateway order ID", async () => {
  let executedQuery;
  const client = {
    async query(sql, values) {
      executedQuery = { sql, values };
      return {
        rows: [
          {
            id: values[0],
            order_id: "order-1",
            attempt_number: 1,
            amount: "200.00",
            currency: "INR",
            status: "PENDING",
            created_at: "2026-12-05T00:00:00.000Z",
            razorpay_order_id: values[1],
          },
        ],
      };
    },
  };

  const linkedPayment = await orderRepository.linkRazorpayOrder(
    "payment-1",
    "rzp-order-1",
    client,
  );

  assert.match(executedQuery.sql, /RETURNING[\s\S]*razorpay_order_id/i);
  assert.deepEqual(executedQuery.values, ["payment-1", "rzp-order-1"]);
  assert.equal(linkedPayment.razorpay_order_id, "rzp-order-1");
});

test("reserves stock without changing on-hand quantity", async () => {
  const statements = [];
  const client = {
    async query(sql, values = []) {
      statements.push({ sql, values });
      if (sql.includes("SELECT stock, active AS product_active")) {
        return { rows: [{ stock: 10, product_active: true }] };
      }
      if (sql.includes("AS reserved_quantity")) {
        return { rows: [{ reserved_quantity: 2 }] };
      }
      return { rows: [] };
    },
  };

  await orderRepository.reserveInventory(
    "order-1",
    [{ id: "item-1", product_id: "product-1", variant_id: null, quantity: 3 }],
    new Date(Date.now() + 60_000),
    client,
  );

  assert.equal(statements.some(({ sql }) => /UPDATE products/.test(sql)), false);
  const reservation = statements.find(({ sql }) =>
    sql.includes("INSERT INTO inventory_reservations"),
  );
  assert.match(reservation.sql, /'RESERVED',FALSE/);
  const ledger = statements.find(({ sql }) =>
    sql.includes("INSERT INTO inventory_transactions"),
  );
  assert.deepEqual(ledger.values.slice(2, 5), [3, 10, 10]);
  assert.match(ledger.sql, /ORDER_RESERVATION/);
});

test("releases new reservations without restoring stock and restores legacy reservations once", async () => {
  for (const scenario of [
    { stock_deducted: false, initialStock: 10, expectedStock: 10, change: 0 },
    { stock_deducted: true, initialStock: 8, expectedStock: 10, change: 2 },
  ]) {
    let stock = scenario.initialStock;
    let transaction;
    const client = {
      async query(sql, values = []) {
        if (sql.includes("FROM inventory_reservations") && sql.includes("FOR UPDATE")) {
          return {
            rows: [{
              id: "reservation-1",
              product_id: "product-1",
              variant_id: null,
              quantity: 2,
              status: "RESERVED",
              stock_deducted: scenario.stock_deducted,
            }],
          };
        }
        if (sql.startsWith("SELECT stock FROM products")) {
          return { rows: [{ stock }] };
        }
        if (sql.includes("UPDATE products") && sql.includes("stock = stock +")) {
          const before = stock;
          stock += values[0];
          return { rows: [{ stock_before: before, stock_after: stock }] };
        }
        if (sql.includes("SET status = 'RELEASED'")) {
          return { rows: [{ id: values[0] }] };
        }
        if (sql.includes("INSERT INTO inventory_transactions")) {
          transaction = {
            transaction_type: "ORDER_CANCELLATION",
            stock_before: values[3],
            stock_after: values[4],
            quantity_change: values[5],
          };
          return { rows: [] };
        }
        if (sql.includes("UPDATE coupon_usage")) return { rows: [] };
        throw new Error(`Unexpected query in release test: ${sql}`);
      },
    };

    await orderRepository.releaseReservations("order-1", client, "test release");
    assert.equal(stock, scenario.expectedStock);
    assert.equal(transaction.quantity_change, scenario.change);
  }
});

test("reserveInventory returns a structured conflict when a selected variant is reserved", async () => {
  const variantId = "10000000-0000-4000-8000-000000000001";
  let lockQuery = "";
  const client = {
    async query(sql, values = []) {
      if (sql.includes("FROM product_variants v") && sql.includes("FOR NO KEY UPDATE")) {
        lockQuery = sql;
        assert.deepEqual(values, [variantId, "product-1"]);
        return {
          rows: [{
            stock: 1,
            product_active: true,
            variant_active: true,
          }],
        };
      }
      if (sql.includes("AS reserved_quantity")) {
        assert.match(sql, /variant_id = \$1/);
        assert.deepEqual(values, [variantId]);
        return { rows: [{ reserved_quantity: 1 }] };
      }
      throw new Error(`Unexpected query in reservation conflict test: ${sql}`);
    },
  };

  await assert.rejects(
    orderRepository.reserveInventory(
      "order-1",
      [{
        id: "order-item-1",
        product_id: "product-1",
        variant_id: variantId,
        product_name: "Test product",
        variant_name: "Small",
        quantity: 1,
      }],
      new Date(Date.now() + 60_000),
      client,
    ),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.errors[0].code, "OUT_OF_STOCK");
      assert.equal(error.errors[0].product_id, "product-1");
      assert.equal(error.errors[0].variant_id, variantId);
      assert.equal(error.errors[0].requested_quantity, 1);
      assert.equal(error.errors[0].available_quantity, 0);
      return true;
    },
  );
  assert.match(lockQuery, /FOR NO KEY UPDATE OF v, p/);
});

test("deducts multiple products and exact variants once after payment capture", async () => {
  const { client, state } = createFinalizeClient({
    reservations: [
      { id: "reservation-product", order_item_id: "item-product", product_id: "product-1", variant_id: null, quantity: 3 },
      { id: "reservation-variant-a", order_item_id: "item-a", product_id: "product-2", variant_id: "variant-a", quantity: 2 },
      { id: "reservation-variant-b", order_item_id: "item-b", product_id: "product-2", variant_id: "variant-b", quantity: 1 },
    ],
    stocks: {
      "product-1": 10,
      "variant-a": 25,
      "variant-b": 7,
      "variant-unselected": 18,
    },
  });
  const capture = {
    orderId: "order-1",
    paymentId: "payment-1",
    razorpayPaymentId: "pay-1",
    amountPaise: 1000,
    currency: "INR",
    amountMatches: true,
  };

  await orderRepository.finalizeCapturedPayment(capture, client);
  await orderRepository.finalizeCapturedPayment(capture, client);

  assert.equal(state.stocks.get("product-1"), 7);
  assert.equal(state.stocks.get("variant-a"), 23);
  assert.equal(state.stocks.get("variant-b"), 6);
  assert.equal(state.stocks.get("variant-unselected"), 18);
  assert.equal(state.order.payment_status, "PAID");
  assert.equal(
    state.transactions.filter((transaction) => transaction.transaction_type === "ORDER_DEDUCTION").length,
    3,
  );
  assert.deepEqual(
    state.transactions.map((transaction) => transaction.quantity_change),
    [-3, -2, -1],
  );
});
