ALTER TABLE products
  ADD COLUMN IF NOT EXISTS is_sample_data BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE subcategories
  ADD COLUMN IF NOT EXISTS is_sample_data BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE products
SET is_sample_data = TRUE,
    active = FALSE,
    featured = FALSE
WHERE (slug = 'api-product-72356aa6' AND sku = 'AP723')
   OR (slug = 'inventory-no-variant-a802d5c3' AND sku = 'INVA8')
   OR (slug = 'development-sample-product' AND sku = 'DS001');
