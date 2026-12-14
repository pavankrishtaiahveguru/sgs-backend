CREATE UNIQUE INDEX IF NOT EXISTS subcategories_category_lower_name_unique_idx
  ON subcategories (category_id, LOWER(name));
