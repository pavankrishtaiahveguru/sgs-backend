const assert = require("node:assert/strict");
const test = require("node:test");
const pool = require("../src/config/database");
const { env } = require("../src/config/env");
const orderRepository = require("../src/repositories/orderRepository");
const orderTrackingRepository = require("../src/repositories/orderTrackingRepository");
const delhiveryService = require("../src/services/delhiveryService");
const dtdcShipmentService = require("../src/services/dtdcShipmentService");
const { quoteDtdcServices } = require("../src/services/dtdcAdapter");
const orderController = require("../src/controllers/orderController");
const { resolveOrderCarrier } = require("../src/utils/orderCarrier");

function fakeCarrierClient() {
  const calls = [];
  const record = (name) => async () => {
    calls.push(name);
    throw new Error(`carrier API must not be called: ${name}`);
  };
  return {
    calls,
    checkPincode: record("checkPincode"),
    createManifest: record("createManifest"),
    getLabel: record("getLabel"),
  };
}

function withPatched(target, patches, fn) {
  const originals = {};
  for (const [key, value] of Object.entries(patches)) {
    originals[key] = target[key];
    target[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(originals)) target[key] = value;
  };
  return Promise.resolve().then(fn).finally(restore);
}

function fakePoolClient(handler) {
  const queries = [];
  return {
    queries,
    client: {
      async query(sql, values) {
        queries.push({ sql: String(sql), values });
        return handler(String(sql), values, queries) || { rows: [] };
      },
      release() {},
    },
  };
}

const rapidoOrder = {
  id: "order-1",
  order_number: "SGS-R1",
  payment_status: "PAID",
  shipping_status: "PROCESSING",
  shipping_carrier: "RAPIDO",
  shipping_service: "RAPIDO_LOCAL",
  delivery_method: "LOCAL_MANUAL",
};
const dtdcOrder = {
  ...rapidoOrder,
  shipping_carrier: "DTDC",
  shipping_service: "DTDC_STANDARD",
  delivery_method: "CARRIER",
};
const delhiveryOrder = {
  ...rapidoOrder,
  shipping_carrier: "DELHIVERY",
  shipping_service: "DELHIVERY_SURFACE",
  delivery_method: "CARRIER",
};

test("resolveOrderCarrier respects the stored carrier and handles legacy orders", () => {
  assert.equal(resolveOrderCarrier(rapidoOrder), "RAPIDO");
  assert.equal(resolveOrderCarrier(dtdcOrder), "DTDC");
  assert.equal(resolveOrderCarrier(delhiveryOrder), "DELHIVERY");
  assert.equal(
    resolveOrderCarrier({ shipping_carrier: null, shipping_service: "STANDARD" }),
    "DELHIVERY",
  );
  assert.equal(
    resolveOrderCarrier({ shipping_carrier: null, shipping_service: "DTDC_STANDARD" }),
    "DTDC",
  );
  assert.equal(
    resolveOrderCarrier({ shipping_carrier: null, delivery_method: "LOCAL_MANUAL" }),
    "RAPIDO",
  );
  // A stored carrier is never overridden by the service name.
  assert.equal(
    resolveOrderCarrier({ shipping_carrier: "RAPIDO", shipping_service: "DELHIVERY" }),
    "RAPIDO",
  );
});

test("Delhivery booking and serviceability are refused for Rapido and DTDC orders", async () => {
  for (const order of [rapidoOrder, dtdcOrder]) {
    const client = fakeCarrierClient();
    await withPatched(
      orderTrackingRepository,
      { getShipmentOrder: async () => order },
      async () => {
        await assert.rejects(
          delhiveryService.createOrderShipment(order.id, client),
          (error) => error.statusCode === 409,
        );
        await assert.rejects(
          delhiveryService.checkOrderServiceability(order.id, client),
          (error) => error.statusCode === 409,
        );
      },
    );
    assert.deepEqual(client.calls, []);
  }
});

test("Delhivery serviceability still runs for Delhivery and legacy orders", async () => {
  const originalLocation = env.delhiveryPickupLocation;
  env.delhiveryPickupLocation = "TEST PICKUP";
  try {
    for (const order of [
      delhiveryOrder,
      {
        ...delhiveryOrder,
        shipping_carrier: null,
        shipping_service: "STANDARD",
        delivery_method: null,
        shipping_address: { postal_code: "500001" },
      },
    ]) {
      const client = fakeCarrierClient();
      await withPatched(
        orderTrackingRepository,
        {
          getShipmentOrder: async () => ({
            ...order,
            shipping_address: { postal_code: "500001" },
          }),
        },
        async () => {
          await assert.rejects(
            delhiveryService.checkOrderServiceability(order.id, client),
            /carrier API must not be called: checkPincode/,
          );
        },
      );
      assert.deepEqual(client.calls, ["checkPincode"]);
    }
  } finally {
    env.delhiveryPickupLocation = originalLocation;
  }
});

test("DTDC pincode check is refused for Rapido and Delhivery orders without any network call", async () => {
  const originalUrl = env.dtdcPincodeApiBaseUrl;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  env.dtdcPincodeApiBaseUrl = "https://dtdc.invalid";
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("no real carrier requests in tests");
  };
  try {
    for (const order of [rapidoOrder, delhiveryOrder]) {
      await withPatched(
        orderTrackingRepository,
        { getShipmentOrder: async () => order },
        () =>
          assert.rejects(
            dtdcShipmentService.checkPincode(order.id),
            (error) => error.statusCode === 409,
          ),
      );
    }
    assert.equal(fetchCalls, 0);
  } finally {
    env.dtdcPincodeApiBaseUrl = originalUrl;
    globalThis.fetch = originalFetch;
  }
});

test("Delhivery shipment reservation refuses other carriers and existing foreign shipments", async () => {
  for (const [orderRow, existing, expectedInsert] of [
    [rapidoOrder, null, false],
    [dtdcOrder, null, false],
    [delhiveryOrder, { creation_status: "FAILED", provider: "DTDC" }, false],
  ]) {
    const { client, queries } = fakePoolClient((sql) => {
      if (/FROM orders WHERE id/i.test(sql)) return { rows: [orderRow] };
      if (/FROM order_shipments/i.test(sql)) {
        return { rows: existing ? [existing] : [] };
      }
      return { rows: [] };
    });
    await withPatched(pool, { connect: async () => client }, () =>
      assert.rejects(
        orderTrackingRepository.reserveShipmentCreation(orderRow.id, "fingerprint"),
        (error) => error.statusCode === 409,
      ),
    );
    assert.equal(
      queries.some(({ sql }) => /INSERT INTO order_shipments|UPDATE order_shipments/i.test(sql)),
      expectedInsert,
    );
    assert.equal(queries.at(-1).sql, "ROLLBACK");
  }
});

test("Delhivery repository operations are scoped to Delhivery shipments", async () => {
  const captured = [];
  await withPatched(
    pool,
    {
      query: async (sql, values) => {
        captured.push({ sql: String(sql), values });
        return { rows: [] };
      },
    },
    async () => {
      await orderTrackingRepository.getShipmentByOrderId("order-1", "DELHIVERY");
      assert.deepEqual(captured[0].values, ["order-1", "DELHIVERY"]);
      assert.match(captured[0].sql, /s\.provider = \$2/);
    },
  );

  const { client, queries } = fakePoolClient(() => ({ rows: [] }));
  await withPatched(pool, { connect: async () => client }, async () => {
    const result = await orderTrackingRepository.applyTrackingEvent({ awb: "AWB123" });
    assert.deepEqual(result, { matched: false });
  });
  assert.match(queries[1].sql, /s\.provider = 'DELHIVERY'/);

  const resolveQueries = fakePoolClient(() => ({ rows: [] }));
  await withPatched(pool, { connect: async () => resolveQueries.client }, () =>
    assert.rejects(
      orderTrackingRepository.resolveUnknownShipment("order-1", "admin-1", {
        awb: null,
        reason: "confirmed with carrier",
      }),
      (error) => error.statusCode === 404,
    ),
  );
  assert.match(resolveQueries.queries[1].sql, /s\.provider = 'DELHIVERY'/);
});

test("Rapido Local manual progress is recorded as an admin status without carrier data", async () => {
  const updates = [];
  const history = [];
  let currentStatus = "PROCESSING";
  const { client, queries } = fakePoolClient((sql, values) => {
    if (/SELECT \* FROM orders/i.test(sql)) {
      return { rows: [{ ...rapidoOrder, shipping_status: currentStatus }] };
    }
    if (/UPDATE orders SET shipping_status/i.test(sql)) {
      updates.push(values);
      currentStatus = values[1];
      return { rows: [{ ...rapidoOrder, shipping_status: values[1] }] };
    }
    if (/INSERT INTO order_status_history/i.test(sql)) {
      history.push(values);
      return { rows: [{ id: "h1" }] };
    }
    return { rows: [] };
  });
  await withPatched(pool, { connect: async () => client }, async () => {
    // Skipping a step is rejected (409) and changes nothing.
    await assert.rejects(
      orderRepository.markRapidoLocalStatus("order-1", "admin-1", "OUT_FOR_DELIVERY", "skipping ahead"),
      (error) => error.statusCode === 409,
    );
    await assert.rejects(
      orderRepository.markRapidoLocalStatus("order-1", "admin-1", "DELIVERED", "skipping ahead"),
      (error) => error.statusCode === 409,
    );
    await orderRepository.markRapidoLocalStatus("order-1", "admin-1", "SHIPPED", "handed to rider");
    await orderRepository.markRapidoLocalStatus("order-1", "admin-1", "OUT_FOR_DELIVERY", "rider on the way");
    await orderRepository.markRapidoLocalStatus("order-1", "admin-1", "DELIVERED", "customer received");
    // Repeating the current status is idempotent.
    await orderRepository.markRapidoLocalStatus("order-1", "admin-1", "DELIVERED", "customer received");
    // Moving backwards is rejected.
    await assert.rejects(
      orderRepository.markRapidoLocalStatus("order-1", "admin-1", "OUT_FOR_DELIVERY", "oops mistake"),
      (error) => error.statusCode === 409,
    );
  });
  assert.deepEqual(updates.map((values) => values[1]), ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.deepEqual(history.map((values) => [values[1], values[2]]), [
    ["SHIPPED", "ADMIN"],
    ["OUT_FOR_DELIVERY", "ADMIN"],
    ["DELIVERED", "ADMIN"],
  ]);
  assert.equal(
    queries.some(({ sql }) => /order_shipments|shipment_tracking_events/i.test(sql)),
    false,
  );
});

test("Rapido manual progress is refused for other carriers, unpaid and unprocessed orders", async () => {
  for (const order of [
    dtdcOrder,
    delhiveryOrder,
    { ...rapidoOrder, payment_status: "PENDING" },
    { ...rapidoOrder, shipping_status: "CONFIRMED" },
    { ...rapidoOrder, shipping_status: "CANCELLED" },
  ]) {
    const { client, queries } = fakePoolClient((sql) =>
      /SELECT \* FROM orders/i.test(sql) ? { rows: [order] } : { rows: [] },
    );
    await withPatched(pool, { connect: async () => client }, () =>
      assert.rejects(
        orderRepository.markRapidoLocalStatus(order.id, "admin-1", "DELIVERED", "manual update"),
        (error) => error.statusCode === 409,
      ),
    );
    assert.equal(queries.some(({ sql }) => /UPDATE orders/i.test(sql)), false);
  }
});

test("admin status endpoint routes manual delivery statuses and rejects unsupported ones", async () => {
  const calls = [];
  const run = async (body) => {
    let outcome;
    const response = {
      status() { return this; },
      json(payload) { outcome = { payload }; return this; },
    };
    await orderController.updateStatus(
      { params: { id: "11111111-1111-4111-8111-111111111111" }, body, admin: { id: "admin-1" } },
      response,
      (error) => { outcome = { error }; },
    );
    for (let i = 0; i < 200 && !outcome; i += 1) await new Promise((resolve) => setImmediate(resolve));
    return outcome;
  };
  await withPatched(
    orderRepository,
    {
      markOrderProcessing: async (...args) => { calls.push(["processing", ...args]); return { id: "11111111-1111-4111-8111-111111111111" }; },
      markRapidoLocalStatus: async (...args) => { calls.push(["rapido", ...args]); return { id: "11111111-1111-4111-8111-111111111111" }; },
      getAllOrders: async () => [{ id: "11111111-1111-4111-8111-111111111111" }],
    },
    () => withPatched(orderTrackingRepository, { getTrackingDetails: async () => ({ timeline: [] }) }, async () => {
      assert.ok((await run({ shipping_status: "processing", reason: "start packing" })).payload);
      assert.ok((await run({ shipping_status: "DELIVERED", reason: "delivered by rider" })).payload);
      assert.equal((await run({ shipping_status: "CANCELLED", reason: "not allowed here" })).error.statusCode, 400);
      assert.equal((await run({ shipping_status: "DELIVERED", reason: "no" })).error.statusCode, 400);
    }),
  );
  assert.deepEqual(calls.map((call) => call[0]), ["processing", "rapido"]);
});

test("DTDC services stay unavailable at checkout without a verified adapter", async () => {
  const services = await quoteDtdcServices({
    originPincode: "503111",
    destinationPincode: "500001",
    totalWeightGrams: 500,
  });
  assert.deepEqual(services.map((service) => service.service), ["DTDC_STANDARD"]);
  for (const service of services) {
    assert.equal(service.available, false);
    assert.equal(service.amount, undefined);
  }
});
