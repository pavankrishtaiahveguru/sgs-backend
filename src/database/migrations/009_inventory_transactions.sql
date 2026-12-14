ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS quantity_change INTEGER,
  ADD COLUMN IF NOT EXISTS previous_quantity INTEGER,
  ADD COLUMN IF NOT EXISTS new_quantity INTEGER;

ALTER TABLE inventory_transactions
  ALTER COLUMN variant_id DROP NOT NULL;

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_quantity_check;

ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_quantity_check
  CHECK (quantity >= 0);

CREATE INDEX IF NOT EXISTS inventory_transactions_product_created_idx
  ON inventory_transactions (product_id, created_at DESC);
