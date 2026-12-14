ALTER TABLE products
  ADD COLUMN weight NUMERIC,
  ADD COLUMN weight_unit VARCHAR(2),
  ADD CONSTRAINT products_weight_positive_check
    CHECK (weight IS NULL OR weight > 0),
  ADD CONSTRAINT products_weight_unit_check
    CHECK (weight_unit IS NULL OR weight_unit IN ('g', 'kg')),
  ADD CONSTRAINT products_weight_pair_check
    CHECK ((weight IS NULL) = (weight_unit IS NULL));
