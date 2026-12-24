-- Return policy version integrity. Additive: no column or policy content is changed.
--
-- 1. At most ONE policy row can be published ("current") at any moment.
-- 2. A policy version is immutable once written. The only permitted updates are
--    unpublishing it (is_published TRUE -> FALSE, done when a newer version is
--    published) and the admins FK clearing created_by when an admin is deleted.
--    A historical version can never be re-published or edited; a change is
--    always a new version.
-- 3. A version that was ever published is permanent history and cannot be deleted
--    (never-published drafts can).
--
-- Written to be safely re-runnable.

-- Legacy clean-up: earlier code never unpublished the previous version, so a
-- database that published more than once has several is_published rows. Keep the
-- newest published version current and mark the older ones as superseded. Only the
-- flag changes; content and published_at are left exactly as they were.
UPDATE return_policies
   SET is_published = FALSE
 WHERE is_published
   AND id <> (SELECT id FROM return_policies WHERE is_published ORDER BY version DESC LIMIT 1);

CREATE OR REPLACE FUNCTION return_policies_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_published OR OLD.published_at IS NOT NULL THEN
      RAISE EXCEPTION 'A published policy version is permanent history and cannot be deleted.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.policy_text IS DISTINCT FROM OLD.policy_text
     OR NEW.return_window_days IS DISTINCT FROM OLD.return_window_days
     OR NEW.exchange_window_days IS DISTINCT FROM OLD.exchange_window_days
     OR NEW.refund_includes_shipping IS DISTINCT FROM OLD.refund_includes_shipping
     OR NEW.reverse_shipping_payer IS DISTINCT FROM OLD.reverse_shipping_payer
     OR NEW.exchange_price_difference_mode IS DISTINCT FROM OLD.exchange_price_difference_mode
     OR NEW.excluded_notes IS DISTINCT FROM OLD.excluded_notes
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'Policy versions are immutable; save a new version instead.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.is_published AND NOT OLD.is_published THEN
    RAISE EXCEPTION 'A policy version cannot be published after it was created; save a new version instead.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL THEN
    RAISE EXCEPTION 'The author of a policy version cannot be changed.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS return_policies_guard_trg ON return_policies;
CREATE TRIGGER return_policies_guard_trg
  BEFORE UPDATE OR DELETE ON return_policies
  FOR EACH ROW EXECUTE FUNCTION return_policies_guard();

-- Exactly one row may satisfy is_published: the index key is a constant.
CREATE UNIQUE INDEX IF NOT EXISTS return_policies_single_published_uidx
  ON return_policies ((TRUE)) WHERE is_published;
