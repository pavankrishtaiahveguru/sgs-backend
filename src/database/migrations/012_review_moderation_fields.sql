ALTER TABLE reviews
  ADD COLUMN IF NOT EXISTS admin_note TEXT,
  ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS reviews_status_created_idx
  ON reviews (status, created_at DESC);

CREATE INDEX IF NOT EXISTS reviews_customer_created_idx
  ON reviews (user_id, created_at DESC);
