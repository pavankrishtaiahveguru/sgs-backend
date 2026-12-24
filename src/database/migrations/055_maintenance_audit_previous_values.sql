-- Maintenance audit: record the PREVIOUS wording next to the new wording.
-- Additive and re-runnable. Existing audit rows are kept untouched: their
-- previous_* columns stay NULL, which means "not recorded" (they pre-date this
-- migration), not "empty".

ALTER TABLE maintenance_audit
  ADD COLUMN IF NOT EXISTS previous_heading VARCHAR(120),
  ADD COLUMN IF NOT EXISTS previous_message VARCHAR(600),
  ADD COLUMN IF NOT EXISTS previous_reopening_message VARCHAR(200);
