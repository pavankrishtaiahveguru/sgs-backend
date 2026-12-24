-- Website maintenance mode. Additive: two new tables, nothing existing is changed.
--
-- maintenance_settings is a singleton (the CHECK pins the only row to id = 1) and
-- ships with maintenance OFF. Enabling it is always an explicit admin action.
-- maintenance_audit keeps one immutable row per save so the history of who turned
-- the storefront off or on, and with which wording, is never lost.
--
-- Written to be safely re-runnable.

CREATE TABLE IF NOT EXISTS maintenance_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  heading VARCHAR(120) NOT NULL DEFAULT 'We''ll be right back',
  message VARCHAR(600) NOT NULL DEFAULT 'Our website is undergoing scheduled maintenance. Thank you for your patience.',
  reopening_message VARCHAR(200),
  updated_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO maintenance_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS maintenance_audit (
  id BIGSERIAL PRIMARY KEY,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  changed_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  changed_by_name VARCHAR(150),
  was_enabled BOOLEAN NOT NULL,
  is_enabled BOOLEAN NOT NULL,
  heading VARCHAR(120) NOT NULL,
  message VARCHAR(600) NOT NULL,
  reopening_message VARCHAR(200)
);

CREATE INDEX IF NOT EXISTS maintenance_audit_changed_at_idx
  ON maintenance_audit (changed_at DESC);
