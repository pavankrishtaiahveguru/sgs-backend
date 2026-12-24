-- Audit trail for the per-request return transport charge. Additive only.
-- The amount itself (transport_charge_paise) was added in 050; it is NULL until
-- an admin records the real courier charge, and is recorded at most once.
ALTER TABLE return_requests
  ADD COLUMN IF NOT EXISTS transport_charge_recorded_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS transport_charge_recorded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS transport_charge_reason TEXT;
