ALTER TABLE order_shipments
  ADD COLUMN IF NOT EXISTS package_weight_kg NUMERIC(12, 3),
  ADD COLUMN IF NOT EXISTS package_length_cm NUMERIC(12, 3),
  ADD COLUMN IF NOT EXISTS package_width_cm NUMERIC(12, 3),
  ADD COLUMN IF NOT EXISTS package_height_cm NUMERIC(12, 3),
  ADD COLUMN IF NOT EXISTS chargeable_weight_kg NUMERIC(12, 3),
  ADD COLUMN IF NOT EXISTS label_file_path TEXT,
  ADD COLUMN IF NOT EXISTS epod_file_path TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_status VARCHAR(24),
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD CONSTRAINT order_shipments_package_weight_positive_check
    CHECK (package_weight_kg IS NULL OR package_weight_kg > 0),
  ADD CONSTRAINT order_shipments_dimensions_positive_check
    CHECK (
      (package_length_cm IS NULL AND package_width_cm IS NULL AND package_height_cm IS NULL)
      OR (
        package_length_cm IS NOT NULL
        AND package_width_cm IS NOT NULL
        AND package_height_cm IS NOT NULL
        AND package_length_cm > 0
        AND package_width_cm > 0
        AND package_height_cm > 0
      )
    ),
  ADD CONSTRAINT order_shipments_cancellation_status_check
    CHECK (
      cancellation_status IS NULL
      OR cancellation_status IN ('NOT_REQUESTED', 'REQUESTED', 'PARTIAL', 'CANCELLED', 'REJECTED')
    );

ALTER TABLE shipment_tracking_events
  ADD COLUMN IF NOT EXISTS provider_status_code VARCHAR(120),
  ADD COLUMN IF NOT EXISTS provider_action VARCHAR(255),
  ADD COLUMN IF NOT EXISTS expected_delivery_date TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS order_shipments_dtdc_reference_idx
  ON order_shipments (shipment_reference)
  WHERE provider = 'DTDC';
CREATE INDEX IF NOT EXISTS order_shipments_dtdc_cancel_status_idx
  ON order_shipments (cancellation_status)
  WHERE provider = 'DTDC';
