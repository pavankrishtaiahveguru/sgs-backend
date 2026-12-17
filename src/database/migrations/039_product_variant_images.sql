-- Optional image for each product variant. The value is the stored upload path,
-- the same form product_images.image_url uses. Existing variants keep NULL.
ALTER TABLE product_variants
  ADD COLUMN IF NOT EXISTS image_url TEXT;
