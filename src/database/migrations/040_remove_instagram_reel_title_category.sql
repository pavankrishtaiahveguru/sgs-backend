-- Reel title and category are no longer used. Existing rows keep their
-- URL, thumbnail, position and active status; only the two columns are removed.
ALTER TABLE instagram_reels
  DROP COLUMN IF EXISTS title,
  DROP COLUMN IF EXISTS category;
