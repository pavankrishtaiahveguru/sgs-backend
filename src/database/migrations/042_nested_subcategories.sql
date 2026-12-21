-- Third catalogue level: Category -> Subcategory -> Nested subcategory.
-- Purely additive. Existing products keep nested_subcategory_id = NULL and
-- behave exactly as before. The main category of a nested subcategory is
-- derived through its parent subcategory (no duplicate category_id column).
CREATE TABLE IF NOT EXISTS nested_subcategories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subcategory_id UUID NOT NULL REFERENCES subcategories(id) ON DELETE RESTRICT,
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(140) NOT NULL,
  description TEXT,
  image TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (subcategory_id, slug),
  -- Target of the composite product foreign key below.
  UNIQUE (subcategory_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS nested_subcategories_subcategory_lower_name_unique_idx
  ON nested_subcategories (subcategory_id, LOWER(name));

CREATE INDEX IF NOT EXISTS nested_subcategories_subcategory_active_order_idx
  ON nested_subcategories (subcategory_id, active, display_order);

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS nested_subcategory_id UUID;

-- A nested subcategory can only be assigned together with its own parent
-- subcategory. With the existing (category_id, subcategory_id) foreign key this
-- guarantees category -> subcategory -> nested consistency at the database level.
-- The composite foreign key is skipped by PostgreSQL when a column is NULL, so
-- the CHECK closes the "nested set but subcategory NULL" gap.
ALTER TABLE products
  ADD CONSTRAINT products_nested_requires_subcategory_check
    CHECK (nested_subcategory_id IS NULL OR subcategory_id IS NOT NULL),
  ADD CONSTRAINT products_subcategory_nested_fkey
    FOREIGN KEY (subcategory_id, nested_subcategory_id)
    REFERENCES nested_subcategories (subcategory_id, id)
    ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS products_nested_subcategory_active_idx
  ON products (nested_subcategory_id, active)
  WHERE nested_subcategory_id IS NOT NULL;
