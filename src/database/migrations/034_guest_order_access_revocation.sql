CREATE TABLE IF NOT EXISTS guest_access_token_revocations (
  token_hash CHAR(64) PRIMARY KEY,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
