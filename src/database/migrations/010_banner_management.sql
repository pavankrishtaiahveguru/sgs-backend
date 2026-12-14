ALTER TABLE hero_banners
  ADD COLUMN IF NOT EXISTS type VARCHAR(20) NOT NULL DEFAULT 'HOME',
  ADD COLUMN IF NOT EXISTS category_id UUID REFERENCES categories(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS position INTEGER,
  ADD COLUMN IF NOT EXISTS alt_text VARCHAR(250);

UPDATE hero_banners
SET position = CASE
  WHEN display_order BETWEEN 1 AND 6 THEN display_order
  ELSE 1
END
WHERE position IS NULL;

UPDATE hero_banners
SET position = 1
WHERE position < 1;

ALTER TABLE hero_banners
  ALTER COLUMN position SET NOT NULL,
  ALTER COLUMN position SET DEFAULT 1,
  ADD CONSTRAINT hero_banners_type_check CHECK (type IN ('HOME', 'CATEGORY')),
  ADD CONSTRAINT hero_banners_position_check CHECK (
    (type = 'HOME' AND position BETWEEN 1 AND 6)
    OR
    (type = 'CATEGORY' AND position BETWEEN 1 AND 3)
  ),
  ADD CONSTRAINT hero_banners_category_check CHECK (
    (type = 'HOME' AND category_id IS NULL)
    OR
    (type = 'CATEGORY' AND category_id IS NOT NULL)
  );

CREATE UNIQUE INDEX IF NOT EXISTS hero_banners_home_position_uidx
  ON hero_banners (position)
  WHERE type = 'HOME';

CREATE UNIQUE INDEX IF NOT EXISTS hero_banners_category_position_uidx
  ON hero_banners (category_id, position)
  WHERE type = 'CATEGORY';

CREATE INDEX IF NOT EXISTS hero_banners_public_query_idx
  ON hero_banners (type, category_id, active, position, start_date, end_date);
