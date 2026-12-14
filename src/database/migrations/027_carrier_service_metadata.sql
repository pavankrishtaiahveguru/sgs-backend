LOCK TABLE orders, order_shipments IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM order_shipments) THEN
    RAISE EXCEPTION
      '027_carrier_service_metadata requires shipment rows to be reconciled before the data-preserving migration can continue.';
  END IF;
END;
$$;

ALTER TABLE orders
  ADD COLUMN shipping_service VARCHAR(32) NOT NULL DEFAULT 'STANDARD';

ALTER TABLE orders
  ADD CONSTRAINT orders_shipping_service_check
    CHECK (shipping_service IN (
      'STANDARD', 'DELHIVERY', 'DTDC_SURFACE', 'DTDC_AIR'
    ));

ALTER TABLE order_shipments
  DROP CONSTRAINT order_shipments_provider_check,
  ADD CONSTRAINT order_shipments_provider_check
    CHECK (provider IN ('DELHIVERY', 'DTDC')),
  ADD COLUMN carrier_service VARCHAR(32) NOT NULL DEFAULT 'DELHIVERY_SURFACE',
  ADD COLUMN service_name VARCHAR(80) NOT NULL DEFAULT 'Delhivery Surface';

ALTER TABLE order_shipments
  ADD CONSTRAINT order_shipments_carrier_service_check
    CHECK (carrier_service IN (
      'DELHIVERY_SURFACE', 'DTDC_SURFACE', 'DTDC_AIR'
    ));
