ALTER TABLE inventory_reservations
  ADD COLUMN stock_deducted BOOLEAN NOT NULL DEFAULT TRUE;

CREATE INDEX inventory_reservations_variant_available_stock_idx
  ON inventory_reservations (variant_id, expires_at)
  WHERE status = 'RESERVED' AND stock_deducted = FALSE;

CREATE INDEX inventory_reservations_product_available_stock_idx
  ON inventory_reservations (product_id, expires_at)
  WHERE status = 'RESERVED'
    AND stock_deducted = FALSE
    AND variant_id IS NULL;
