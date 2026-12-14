ALTER TABLE reviews
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN guest_order_id UUID REFERENCES orders(id) ON DELETE RESTRICT,
  ADD CONSTRAINT reviews_actor_check CHECK (
    (user_id IS NOT NULL AND guest_order_id IS NULL)
    OR
    (user_id IS NULL AND guest_order_id IS NOT NULL)
  );

CREATE UNIQUE INDEX reviews_guest_order_product_unique_idx
  ON reviews (guest_order_id, product_id)
  WHERE guest_order_id IS NOT NULL;

CREATE INDEX reviews_guest_order_created_idx
  ON reviews (guest_order_id, created_at DESC)
  WHERE guest_order_id IS NOT NULL;
