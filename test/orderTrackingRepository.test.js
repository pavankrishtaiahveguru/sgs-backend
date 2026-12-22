const assert = require("node:assert/strict");
const test = require("node:test");
const pool = require("../src/config/database");
const orderTrackingRepository = require("../src/repositories/orderTrackingRepository");

test("getShipmentOrder retrieves the stored package weight and shipment ID", async () => {
  const originalQuery = pool.query;
  let captured;
  pool.query = async (sql, values) => {
    captured = { sql, values };
    return {
      rows: [{
        id: "order-id",
        order_number: "SGS-TN005",
        package_weight_grams: "250.000",
        payment_method: "upi",
        shipment_id: "shipment-id",
        items: [{
          product_name: "Temple-style Necklace Set",
          quantity: 1,
        }],
      }],
    };
  };

  try {
    const order = await orderTrackingRepository.getShipmentOrder("order-id");

    assert.equal(order.package_weight_grams, "250.000");
    assert.equal(order.payment_method, "upi");
    assert.equal(order.shipment_id, "shipment-id");
    assert.equal(order.items[0].quantity, 1);
    assert.match(captured.sql, /o\.package_weight_grams/i);
    assert.match(captured.sql, /o\.payment_method/i);
    assert.match(captured.sql, /p\.method/i);
    assert.match(captured.sql, /p\.status = 'CAPTURED'/i);
    assert.match(captured.sql, /os\.id AS shipment_id/i);
    assert.match(captured.sql, /LEFT JOIN order_shipments os ON os\.order_id = o\.id/i);
    assert.deepEqual(captured.values, ["order-id"]);
  } finally {
    pool.query = originalQuery;
  }
});

test("getTrackingDetails selects IDs for order status timeline entries", async () => {
  const originalQuery = pool.query;
  const queries = [];

  pool.query = async (sql) => {
    queries.push(sql);
    if (sql.includes("FROM order_status_history")) {
      return { rows: [{ id: "history-id", status: "ORDER_PLACED" }] };
    }
    if (sql.includes("FROM order_shipments")) return { rows: [] };
    if (sql.includes("FROM shipment_tracking_events")) return { rows: [] };
    throw new Error(`Unexpected tracking query: ${sql}`);
  };

  try {
    const tracking = await orderTrackingRepository.getTrackingDetails("order-id");
    const timelineQuery = queries.find((sql) => sql.includes("FROM order_status_history"));

    assert.match(timelineQuery, /SELECT\s+id\s*,/i);
    assert.equal(tracking.timeline[0].id, "history-id");
  } finally {
    pool.query = originalQuery;
  }
});

test("getTrackingDetails keeps the registered pickup location admin-only", async () => {
  const originalQuery = pool.query;
  pool.query = async (sql) => {
    if (sql.includes("FROM order_status_history")) return { rows: [] };
    if (sql.includes("FROM order_shipments")) {
      return { rows: [{ pickup_location: "SGS Registered Pickup" }] };
    }
    if (sql.includes("FROM shipment_tracking_events")) return { rows: [] };
    throw new Error(`Unexpected tracking query: ${sql}`);
  };

  try {
    const customerTracking = await orderTrackingRepository.getTrackingDetails("order-id");
    const adminTracking = await orderTrackingRepository.getTrackingDetails("order-id", {
      admin: true,
    });

    assert.equal(customerTracking.shipment.pickup_location, undefined);
    assert.equal(adminTracking.shipment.pickup_location, "SGS Registered Pickup");
  } finally {
    pool.query = originalQuery;
  }
});

test("getTrackingDetails never gives customers the server label path", async () => {
  const originalQuery = pool.query;
  pool.query = async (sql) => {
    if (sql.includes("FROM order_status_history")) return { rows: [] };
    if (sql.includes("FROM order_shipments")) {
      return { rows: [{ awb: "D1", label_file_path: "dtdc-labels/internal/order-1.pdf" }] };
    }
    if (sql.includes("FROM shipment_tracking_events")) return { rows: [] };
    throw new Error(`Unexpected tracking query: ${sql}`);
  };
  try {
    const customer = await orderTrackingRepository.getTrackingDetails("order-id");
    const admin = await orderTrackingRepository.getTrackingDetails("order-id", { admin: true });
    assert.equal(customer.shipment.label_file_path, undefined);
    assert.equal(customer.shipment.has_label, true);
    assert.equal(admin.shipment.label_file_path, "dtdc-labels/internal/order-1.pdf");
  } finally {
    pool.query = originalQuery;
  }
});
