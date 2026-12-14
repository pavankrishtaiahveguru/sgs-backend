UPDATE products
SET sku = 'AP723'
WHERE slug = 'api-product-72356aa6'
  AND sku = 'API-P-72356aa6';

UPDATE products
SET sku = 'INVA8'
WHERE slug = 'inventory-no-variant-a802d5c3'
  AND sku IS NULL;

UPDATE products
SET sku = 'DS001'
WHERE slug = 'development-sample-product'
  AND sku = 'DEMO-SAMPLE-001';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM products
    WHERE sku IS NULL OR sku !~ '^[A-Z0-9]{5}$'
  ) THEN
    RAISE EXCEPTION
      'Cannot enforce product SKU integrity: resolve remaining products with missing or invalid SKUs first.';
  END IF;
END;
$$;

ALTER TABLE products
  ALTER COLUMN sku SET NOT NULL;

ALTER TABLE products
  ADD CONSTRAINT products_sku_five_uppercase_chk
  CHECK (sku ~ '^[A-Z0-9]{5}$');
