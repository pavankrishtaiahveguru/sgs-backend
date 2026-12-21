-- Optional package dimensions for products, and optional shipping weight and
-- dimensions per variant. Everything is nullable and additive:
--   * existing products keep their weight/weight_unit untouched;
--   * a variant with NULL weight/dimensions falls back to its parent product;
--   * no values are backfilled, so nothing is invented for legacy rows.
-- Dimensions are centimetres and must be supplied all-or-none.

ALTER TABLE products
  ADD COLUMN package_length_cm NUMERIC(8, 2),
  ADD COLUMN package_width_cm  NUMERIC(8, 2),
  ADD COLUMN package_height_cm NUMERIC(8, 2),
  ADD CONSTRAINT products_package_dimensions_check CHECK (
    (package_length_cm IS NULL AND package_width_cm IS NULL AND package_height_cm IS NULL)
    OR (
      package_length_cm IS NOT NULL AND package_width_cm IS NOT NULL
      AND package_height_cm IS NOT NULL
      AND package_length_cm > 0 AND package_width_cm > 0 AND package_height_cm > 0
    )
  );

ALTER TABLE product_variants
  ADD COLUMN weight NUMERIC,
  ADD COLUMN weight_unit VARCHAR(2),
  ADD COLUMN package_length_cm NUMERIC(8, 2),
  ADD COLUMN package_width_cm  NUMERIC(8, 2),
  ADD COLUMN package_height_cm NUMERIC(8, 2),
  ADD CONSTRAINT product_variants_weight_positive_check
    CHECK (weight IS NULL OR weight > 0),
  ADD CONSTRAINT product_variants_weight_unit_check
    CHECK (weight_unit IS NULL OR weight_unit IN ('g', 'kg')),
  ADD CONSTRAINT product_variants_weight_pair_check
    CHECK ((weight IS NULL) = (weight_unit IS NULL)),
  ADD CONSTRAINT product_variants_package_dimensions_check CHECK (
    (package_length_cm IS NULL AND package_width_cm IS NULL AND package_height_cm IS NULL)
    OR (
      package_length_cm IS NOT NULL AND package_width_cm IS NOT NULL
      AND package_height_cm IS NOT NULL
      AND package_length_cm > 0 AND package_width_cm > 0 AND package_height_cm > 0
    )
  );
