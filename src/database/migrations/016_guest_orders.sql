ALTER TABLE orders
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN guest_name VARCHAR(120),
  ADD COLUMN guest_mobile VARCHAR(16),
  ADD COLUMN is_guest_order BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT orders_guest_identity_check CHECK (
    (is_guest_order AND user_id IS NULL AND guest_name IS NOT NULL AND guest_mobile IS NOT NULL)
    OR
    (NOT is_guest_order AND user_id IS NOT NULL AND guest_name IS NULL AND guest_mobile IS NULL)
  );

ALTER TABLE coupon_usage
  ALTER COLUMN user_id DROP NOT NULL;

CREATE TABLE guest_order_access (
  order_id UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX orders_guest_created_idx
  ON orders (created_at DESC)
  WHERE is_guest_order = TRUE;
