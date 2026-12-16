-- Single global storefront notice (one row), with at most four ordered points.
CREATE TABLE IF NOT EXISTS important_notices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  singleton BOOLEAN NOT NULL DEFAULT TRUE UNIQUE CHECK (singleton),
  title VARCHAR(80) NOT NULL DEFAULT 'IMPORTANT NOTICE',
  is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS important_notice_points (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notice_id UUID NOT NULL REFERENCES important_notices(id) ON DELETE CASCADE,
  content VARCHAR(300) NOT NULL CHECK (length(btrim(content)) > 0),
  -- Slots 1-4 plus uniqueness make a fifth point impossible at the database level.
  display_order SMALLINT NOT NULL CHECK (display_order BETWEEN 1 AND 4),
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (notice_id, display_order)
);
