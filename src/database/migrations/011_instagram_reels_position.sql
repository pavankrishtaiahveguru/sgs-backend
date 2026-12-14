ALTER TABLE instagram_reels
  ADD COLUMN IF NOT EXISTS position INTEGER;

WITH ordered AS (
  SELECT id,
         ROW_NUMBER() OVER (
           ORDER BY COALESCE(NULLIF(display_order, 0), 2147483647),
                    created_at ASC,
                    id ASC
         ) AS next_position
  FROM instagram_reels
)
UPDATE instagram_reels r
SET position = ordered.next_position,
    display_order = ordered.next_position
FROM ordered
WHERE r.id = ordered.id;

ALTER TABLE instagram_reels
  ALTER COLUMN position SET NOT NULL,
  ALTER COLUMN position SET DEFAULT 1,
  ADD CONSTRAINT instagram_reels_position_positive_check CHECK (position > 0);

CREATE UNIQUE INDEX IF NOT EXISTS instagram_reels_position_uidx
  ON instagram_reels (position);

CREATE INDEX IF NOT EXISTS instagram_reels_public_query_idx
  ON instagram_reels (active, position);
