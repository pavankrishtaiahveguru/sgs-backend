ALTER TABLE coupons
  ADD COLUMN IF NOT EXISTS maximum_order_amount NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS first_order_only BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS free_shipping BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'coupons_maximum_order_amount_check'
  ) THEN
    ALTER TABLE coupons
      ADD CONSTRAINT coupons_maximum_order_amount_check
      CHECK (maximum_order_amount IS NULL OR maximum_order_amount >= 0);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS coupon_categories (
  coupon_id UUID NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  category_id UUID NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (coupon_id, category_id)
);

CREATE TABLE IF NOT EXISTS coupon_subcategories (
  coupon_id UUID NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  subcategory_id UUID NOT NULL REFERENCES subcategories(id) ON DELETE CASCADE,
  PRIMARY KEY (coupon_id, subcategory_id)
);

CREATE TABLE IF NOT EXISTS coupon_products (
  coupon_id UUID NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  PRIMARY KEY (coupon_id, product_id)
);

CREATE INDEX IF NOT EXISTS coupon_categories_category_idx
  ON coupon_categories (category_id);
CREATE INDEX IF NOT EXISTS coupon_subcategories_subcategory_idx
  ON coupon_subcategories (subcategory_id);
CREATE INDEX IF NOT EXISTS coupon_products_product_idx
  ON coupon_products (product_id);
