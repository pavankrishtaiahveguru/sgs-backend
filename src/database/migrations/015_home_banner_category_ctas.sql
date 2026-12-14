UPDATE hero_banners AS banner
SET cta_text = category.name,
    cta_url = '/category/' || category.slug,
    updated_at = NOW()
FROM categories AS category
WHERE banner.type = 'HOME'
  AND banner.position BETWEEN 1 AND 6
  AND category.active = TRUE
  AND lower(category.name) = CASE banner.position
    WHEN 1 THEN 'imitation jewellery'
    WHEN 2 THEN 'baby cradles'
    WHEN 3 THEN 'fancy costumes'
    WHEN 4 THEN 'cosmetics'
    WHEN 5 THEN 'general store'
    WHEN 6 THEN 'glass bangles'
  END;
