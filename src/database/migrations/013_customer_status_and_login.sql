ALTER TABLE users
  ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS users_status_created_idx
  ON users (status, created_at DESC);

CREATE INDEX IF NOT EXISTS users_email_lower_idx
  ON users (LOWER(email));

CREATE INDEX IF NOT EXISTS users_mobile_idx
  ON users (mobile);
