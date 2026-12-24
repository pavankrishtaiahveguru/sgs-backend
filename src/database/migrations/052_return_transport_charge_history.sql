-- Immutable history of every return transport charge: the first record and each
-- later correction. Additive only. return_requests.transport_charge_paise (and its
-- recorded_by/at/reason columns) always hold the LATEST value, which is the only
-- one refund calculations use; this table keeps all of them.
CREATE TABLE return_transport_charge_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES return_requests(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('RECORDED','CORRECTED')),
  previous_amount_paise BIGINT CHECK (previous_amount_paise IS NULL OR previous_amount_paise >= 0),
  amount_paise BIGINT NOT NULL CHECK (amount_paise >= 0),
  reason TEXT,
  -- Kept without a foreign key on purpose: deleting an admin must never touch audit rows.
  admin_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (request_id, sequence),
  CHECK ((kind = 'RECORDED') = (previous_amount_paise IS NULL)),
  CHECK (kind = 'RECORDED' OR (reason IS NOT NULL AND length(btrim(reason)) >= 3))
);

-- Append-only: rows can never be edited, and can only disappear together with
-- their request (cascade), never on their own.
CREATE FUNCTION return_transport_charge_history_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'return transport charge history is immutable' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM return_requests WHERE id = OLD.request_id) THEN
    RAISE EXCEPTION 'return transport charge history is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER return_transport_charge_history_immutable
  BEFORE UPDATE OR DELETE ON return_transport_charge_history
  FOR EACH ROW EXECUTE FUNCTION return_transport_charge_history_guard();

-- Charges recorded before this table existed become the first history entry.
INSERT INTO return_transport_charge_history (request_id, sequence, kind, amount_paise, reason, admin_id, created_at)
SELECT id, 1, 'RECORDED', transport_charge_paise, transport_charge_reason, transport_charge_recorded_by,
       COALESCE(transport_charge_recorded_at, NOW())
FROM return_requests WHERE transport_charge_paise IS NOT NULL;
