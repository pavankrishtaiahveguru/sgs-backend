ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS product_id_snapshot UUID,
  ADD COLUMN IF NOT EXISTS variant_id_snapshot UUID,
  ADD COLUMN IF NOT EXISTS product_name_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS product_sku_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS variant_name_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS variant_size_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS variant_sku_snapshot TEXT;

WITH snapshot_values AS (
  SELECT
    it.id,
    COALESCE(it.product_id, v.product_id) AS product_id_snapshot,
    it.variant_id AS variant_id_snapshot,
    p.name AS product_name_snapshot,
    p.sku AS product_sku_snapshot,
    v.variant_name AS variant_name_snapshot,
    v.size AS variant_size_snapshot,
    v.sku AS variant_sku_snapshot
  FROM inventory_transactions it
  LEFT JOIN product_variants v ON v.id = it.variant_id
  LEFT JOIN products p ON p.id = COALESCE(it.product_id, v.product_id)
)
UPDATE inventory_transactions it
SET product_id_snapshot = COALESCE(
      it.product_id_snapshot,
      snapshot_values.product_id_snapshot
    ),
    variant_id_snapshot = COALESCE(
      it.variant_id_snapshot,
      snapshot_values.variant_id_snapshot
    ),
    product_name_snapshot = COALESCE(
      it.product_name_snapshot,
      snapshot_values.product_name_snapshot
    ),
    product_sku_snapshot = COALESCE(
      it.product_sku_snapshot,
      snapshot_values.product_sku_snapshot
    ),
    variant_name_snapshot = COALESCE(
      it.variant_name_snapshot,
      snapshot_values.variant_name_snapshot
    ),
    variant_size_snapshot = COALESCE(
      it.variant_size_snapshot,
      snapshot_values.variant_size_snapshot
    ),
    variant_sku_snapshot = COALESCE(
      it.variant_sku_snapshot,
      snapshot_values.variant_sku_snapshot
    )
FROM snapshot_values
WHERE it.id = snapshot_values.id;

CREATE OR REPLACE FUNCTION capture_inventory_transaction_snapshots()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  resolved_product_id UUID;
  resolved_product_name TEXT;
  resolved_product_sku TEXT;
  resolved_variant_name TEXT;
  resolved_variant_size TEXT;
  resolved_variant_sku TEXT;
BEGIN
  IF NEW.variant_id IS NOT NULL THEN
    SELECT
      v.product_id,
      p.name,
      p.sku,
      v.variant_name,
      v.size,
      v.sku
    INTO
      resolved_product_id,
      resolved_product_name,
      resolved_product_sku,
      resolved_variant_name,
      resolved_variant_size,
      resolved_variant_sku
    FROM product_variants v
    JOIN products p ON p.id = v.product_id
    WHERE v.id = NEW.variant_id;
  ELSIF NEW.product_id IS NOT NULL THEN
    SELECT p.name, p.sku
    INTO resolved_product_name, resolved_product_sku
    FROM products p
    WHERE p.id = NEW.product_id;
    resolved_product_id := NEW.product_id;
  END IF;

  NEW.product_id_snapshot := COALESCE(
    NEW.product_id_snapshot,
    NEW.product_id,
    resolved_product_id
  );
  NEW.variant_id_snapshot := COALESCE(
    NEW.variant_id_snapshot,
    NEW.variant_id
  );
  NEW.product_name_snapshot := COALESCE(
    NEW.product_name_snapshot,
    resolved_product_name
  );
  NEW.product_sku_snapshot := COALESCE(
    NEW.product_sku_snapshot,
    resolved_product_sku
  );
  NEW.variant_name_snapshot := COALESCE(
    NEW.variant_name_snapshot,
    resolved_variant_name
  );
  NEW.variant_size_snapshot := COALESCE(
    NEW.variant_size_snapshot,
    resolved_variant_size
  );
  NEW.variant_sku_snapshot := COALESCE(
    NEW.variant_sku_snapshot,
    resolved_variant_sku
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS inventory_transactions_capture_snapshots
  ON inventory_transactions;
CREATE TRIGGER inventory_transactions_capture_snapshots
BEFORE INSERT OR UPDATE OF product_id, variant_id
ON inventory_transactions
FOR EACH ROW
EXECUTE FUNCTION capture_inventory_transaction_snapshots();

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_product_id_fkey,
  DROP CONSTRAINT IF EXISTS inventory_transactions_variant_id_fkey,
  ADD CONSTRAINT inventory_transactions_product_id_fkey
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
  ADD CONSTRAINT inventory_transactions_variant_id_fkey
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS inventory_transactions_product_snapshot_created_idx
  ON inventory_transactions (product_id_snapshot, created_at DESC)
  WHERE product_id_snapshot IS NOT NULL;
