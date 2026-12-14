ALTER TABLE orders
  ADD COLUMN checkout_fingerprint VARCHAR(64),
  ADD COLUMN reservation_expires_at TIMESTAMPTZ,
  ADD COLUMN reconciliation_status VARCHAR(48) NOT NULL DEFAULT 'NONE';

ALTER TABLE orders
  DROP CONSTRAINT IF EXISTS orders_payment_status_check,
  ADD CONSTRAINT orders_payment_status_check
    CHECK (payment_status IN (
      'PENDING', 'PAID', 'FAILED', 'EXPIRED',
      'RECONCILIATION_REQUIRED', 'REFUNDED', 'PARTIALLY_REFUNDED'
    )),
  DROP CONSTRAINT IF EXISTS orders_shipping_status_check,
  ADD CONSTRAINT orders_shipping_status_check
    CHECK (shipping_status IN (
      'PENDING', 'CONFIRMED', 'PROCESSING', 'SHIPPED',
      'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'RETURNED'
    )),
  ADD CONSTRAINT orders_reconciliation_status_check
    CHECK (reconciliation_status IN (
      'NONE', 'INVENTORY_REFUND_REQUIRED',
      'PAYMENT_MISMATCH_REFUND_REQUIRED',
      'DUPLICATE_PAYMENT_REFUND_REQUIRED',
      'LATE_CAPTURE_REFUND_REQUIRED',
      'LEGACY_CAPTURE_REVIEW', 'RESOLVED'
    ));

UPDATE orders o
SET payment_status = 'RECONCILIATION_REQUIRED',
    reconciliation_status = 'LEGACY_CAPTURE_REVIEW'
WHERE o.payment_status = 'PENDING'
  AND EXISTS (
    SELECT 1
    FROM payments p
    WHERE p.order_id = o.id AND p.status = 'CAPTURED'
  );

UPDATE orders
SET reservation_expires_at = created_at + INTERVAL '20 minutes'
WHERE payment_status = 'PENDING' AND reservation_expires_at IS NULL;

CREATE INDEX orders_checkout_fingerprint_idx
  ON orders (user_id, checkout_fingerprint, created_at DESC)
  WHERE checkout_fingerprint IS NOT NULL;
CREATE INDEX orders_pending_reservation_expiry_idx
  ON orders (reservation_expires_at)
  WHERE payment_status = 'PENDING';

ALTER TABLE payments
  ADD COLUMN attempt_number INTEGER,
  ADD COLUMN gateway_amount_paise BIGINT,
  ADD COLUMN gateway_currency VARCHAR(8),
  ADD COLUMN failure_code VARCHAR(80),
  ADD COLUMN refund_status VARCHAR(16) NOT NULL DEFAULT 'NONE';

WITH numbered_attempts AS (
  SELECT id, ROW_NUMBER() OVER (
    PARTITION BY order_id ORDER BY created_at, id
  )::INTEGER AS attempt_number
  FROM payments
)
UPDATE payments p
SET attempt_number = numbered_attempts.attempt_number
FROM numbered_attempts
WHERE p.id = numbered_attempts.id;

ALTER TABLE payments
  ALTER COLUMN attempt_number SET NOT NULL,
  ALTER COLUMN attempt_number SET DEFAULT 1,
  DROP CONSTRAINT IF EXISTS payments_status_check,
  ADD CONSTRAINT payments_status_check
    CHECK (status IN (
      'PENDING', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'EXPIRED', 'REFUNDED'
    )),
  ADD CONSTRAINT payments_refund_status_check
    CHECK (refund_status IN ('NONE', 'REQUIRED', 'PROCESSING', 'REFUNDED', 'FAILED'));

UPDATE payments
SET refund_status = 'REFUNDED'
WHERE refund_id IS NOT NULL;

UPDATE payments
SET refund_status = 'REQUIRED'
WHERE status = 'CAPTURED'
  AND refund_id IS NULL
  AND order_id IN (
    SELECT id FROM orders WHERE reconciliation_status = 'LEGACY_CAPTURE_REVIEW'
  );

CREATE UNIQUE INDEX payments_order_attempt_unique_idx
  ON payments (order_id, attempt_number);
CREATE UNIQUE INDEX payments_refund_id_unique_idx
  ON payments (refund_id)
  WHERE refund_id IS NOT NULL;
CREATE INDEX payments_order_created_idx
  ON payments (order_id, created_at DESC);

ALTER TABLE coupon_usage
  ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'REDEEMED',
  ADD COLUMN expires_at TIMESTAMPTZ,
  ADD CONSTRAINT coupon_usage_status_check
    CHECK (status IN ('RESERVED', 'REDEEMED', 'RELEASED'));

CREATE INDEX coupon_usage_active_limit_idx
  ON coupon_usage (coupon_id, user_id, status, expires_at);

CREATE TABLE inventory_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  order_item_id UUID NOT NULL UNIQUE REFERENCES order_items(id) ON DELETE RESTRICT,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  variant_id UUID REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status VARCHAR(16) NOT NULL DEFAULT 'RESERVED'
    CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX inventory_reservations_order_status_idx
  ON inventory_reservations (order_id, status);
CREATE INDEX inventory_reservations_expiry_idx
  ON inventory_reservations (expires_at)
  WHERE status = 'RESERVED';

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_transaction_type_check,
  ADD CONSTRAINT inventory_transactions_transaction_type_check
    CHECK (transaction_type IN (
      'STOCK_IN', 'STOCK_OUT', 'ADJUSTMENT', 'ORDER_DEDUCTION',
      'ORDER_RESERVATION', 'ORDER_CANCELLATION', 'RETURN'
    ));

CREATE TABLE razorpay_webhook_events (
  event_id VARCHAR(255) PRIMARY KEY,
  event_type VARCHAR(120) NOT NULL,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  payment_id VARCHAR(120),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX razorpay_webhook_events_processed_idx
  ON razorpay_webhook_events (processed_at DESC);
