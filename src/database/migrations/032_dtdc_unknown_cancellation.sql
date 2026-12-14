ALTER TABLE order_shipments
  DROP CONSTRAINT IF EXISTS order_shipments_cancellation_status_check,
  ADD CONSTRAINT order_shipments_cancellation_status_check
    CHECK (
      cancellation_status IS NULL
      OR cancellation_status IN (
        'NOT_REQUESTED',
        'REQUESTED',
        'UNKNOWN',
        'PARTIAL',
        'CANCELLED',
        'REJECTED'
      )
    );
