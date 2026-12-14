ALTER TABLE products
  ADD COLUMN rapido_local_delivery_price NUMERIC(12, 2),
  ADD CONSTRAINT products_rapido_local_delivery_price_check
    CHECK (
      rapido_local_delivery_price IS NULL OR
      rapido_local_delivery_price >= 0
    );

ALTER TABLE orders
  DROP CONSTRAINT orders_shipping_service_check,
  ADD CONSTRAINT orders_shipping_service_check
    CHECK (shipping_service IN (
      'STANDARD',
      'DELHIVERY',
      'DELHIVERY_SURFACE',
      'DTDC_SURFACE',
      'DTDC_AIR',
      'RAPIDO_LOCAL'
    )),
  ADD COLUMN shipping_carrier VARCHAR(24)
    CHECK (shipping_carrier IN ('DELHIVERY', 'DTDC', 'RAPIDO')),
  ADD COLUMN shipping_service_name VARCHAR(80),
  ADD COLUMN package_weight_grams NUMERIC(12, 3)
    CHECK (package_weight_grams > 0),
  ADD COLUMN delivery_method VARCHAR(24)
    CHECK (delivery_method IN ('CARRIER', 'LOCAL_MANUAL'));
