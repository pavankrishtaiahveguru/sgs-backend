-- Category banners: raise the per-category capacity from 3 to 4 positions.
-- Widening only: every existing row (HOME 1-6, CATEGORY 1-3) still satisfies
-- the new constraint, so no data is read, moved or deleted.
-- The unique (category_id, position) index is unchanged and keeps acting as a
-- hard database-level backstop: a category can never hold more than 4 banners.
ALTER TABLE hero_banners
  DROP CONSTRAINT IF EXISTS hero_banners_position_check;

ALTER TABLE hero_banners
  ADD CONSTRAINT hero_banners_position_check CHECK (
    (type = 'HOME' AND position BETWEEN 1 AND 6)
    OR
    (type = 'CATEGORY' AND position BETWEEN 1 AND 4)
  );
