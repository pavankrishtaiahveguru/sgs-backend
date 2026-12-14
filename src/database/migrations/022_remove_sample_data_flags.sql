ALTER TABLE products
  DROP COLUMN IF EXISTS is_sample_data;

ALTER TABLE subcategories
  DROP COLUMN IF EXISTS is_sample_data;
