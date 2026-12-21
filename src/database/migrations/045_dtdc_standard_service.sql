-- DTDC Standard becomes the only DTDC service offered for new orders.
-- Additive: DTDC_STANDARD is allowed alongside every existing value, so
-- historical DTDC_SURFACE / DTDC_AIR orders and shipments stay valid and are
-- never rewritten. The application (checkout validation and the booking
-- service) is what restricts new orders to DTDC_STANDARD and refuses to book a
-- historical Surface/Air order as Standard.

ALTER TABLE orders
  DROP CONSTRAINT orders_shipping_service_check,
  ADD CONSTRAINT orders_shipping_service_check
    CHECK (shipping_service IN (
      'STANDARD',
      'DELHIVERY',
      'DELHIVERY_SURFACE',
      'DTDC_SURFACE',
      'DTDC_AIR',
      'DTDC_STANDARD',
      'RAPIDO_LOCAL'
    ));

ALTER TABLE order_shipments
  DROP CONSTRAINT order_shipments_carrier_service_check,
  ADD CONSTRAINT order_shipments_carrier_service_check
    CHECK (carrier_service IN (
      'DELHIVERY_SURFACE',
      'DTDC_SURFACE',
      'DTDC_AIR',
      'DTDC_STANDARD'
    ));
