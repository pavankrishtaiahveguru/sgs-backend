const AppError = require("./appError");

const CARRIER_LABELS = Object.freeze({
  DELHIVERY: "Delhivery",
  DTDC: "DTDC",
  RAPIDO: "Rapido Local",
});

// Resolves the delivery partner an order was placed with. Orders created before
// migration 029 have no shipping_carrier; those only ever used Delhivery, so a
// missing carrier with a legacy/empty service resolves to DELHIVERY. A stored
// carrier is never replaced by a default.
function resolveOrderCarrier(order = {}) {
  if (order.shipping_carrier) return order.shipping_carrier;
  const service = order.shipping_service;
  if (typeof service === "string") {
    if (service.startsWith("DTDC")) return "DTDC";
    if (service === "RAPIDO_LOCAL") return "RAPIDO";
  }
  if (order.delivery_method === "LOCAL_MANUAL") return "RAPIDO";
  return "DELHIVERY";
}

// Throws unless the order was placed with the expected carrier, so one
// carrier's API actions can never run for another carrier's order.
function assertOrderCarrier(order, expectedCarrier) {
  const actual = resolveOrderCarrier(order);
  if (actual !== expectedCarrier) {
    throw new AppError(
      `This order was placed with ${CARRIER_LABELS[actual] || "another delivery partner"}; ${CARRIER_LABELS[expectedCarrier]} shipment actions are not available for it.`,
      409,
    );
  }
}

module.exports = { resolveOrderCarrier, assertOrderCarrier, CARRIER_LABELS };
