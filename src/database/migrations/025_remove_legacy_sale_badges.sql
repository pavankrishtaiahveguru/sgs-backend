UPDATE products AS product
SET badges = COALESCE(
  (
    SELECT jsonb_agg(badge.value ORDER BY badge.ordinality)
    FROM jsonb_array_elements(product.badges)
      WITH ORDINALITY AS badge(value, ordinality)
    WHERE badge.value <> '"SALE"'::jsonb
  ),
  '[]'::jsonb
)
WHERE jsonb_typeof(product.badges) = 'array'
  AND product.badges @> '["SALE"]'::jsonb;
