-- Return & Exchange workflow upgrade. Additive only: no existing column, status,
-- constraint, row or relationship is changed.
--
-- * request_category separates wrong/damaged claims, customer-initiated returns
--   and exchanges. Legacy rows are classified from request_type only.
-- * Timestamps are written by the database (NOW()), never by the browser.
-- * customer_submission_deadline limits only the CUSTOMER's right to submit.
--   admin_approval_deadline is an admin review SLA: nothing in the database acts
--   on it, it only drives the derived OVERDUE state.
-- * refund_calculation stores the audit snapshot of the refund arithmetic.

ALTER TABLE return_requests
  ADD COLUMN IF NOT EXISTS request_category VARCHAR(20),
  ADD COLUMN IF NOT EXISTS issue_type VARCHAR(20),
  ADD COLUMN IF NOT EXISTS delivered_at_snapshot TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS customer_submission_deadline TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS admin_approval_deadline TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS admin_decision_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS admin_decision_reason TEXT,
  ADD COLUMN IF NOT EXISTS admin_decision_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS transport_payer VARCHAR(10),
  ADD COLUMN IF NOT EXISTS transport_charge_paise BIGINT,
  ADD COLUMN IF NOT EXISTS refund_calculation JSONB;

UPDATE return_requests
SET request_category = CASE request_type WHEN 'EXCHANGE' THEN 'EXCHANGE' ELSE 'CUSTOMER_RETURN' END
WHERE request_category IS NULL;

ALTER TABLE return_requests
  ADD CONSTRAINT return_requests_category_check
    CHECK (request_category IS NULL OR request_category IN ('WRONG_DAMAGED','CUSTOMER_RETURN','EXCHANGE')),
  ADD CONSTRAINT return_requests_issue_type_check
    CHECK (issue_type IS NULL OR issue_type IN ('WRONG_ITEM','DAMAGED_ITEM','DEFECTIVE_ITEM')),
  ADD CONSTRAINT return_requests_transport_payer_check
    CHECK (transport_payer IS NULL OR transport_payer IN ('CUSTOMER','STORE')),
  ADD CONSTRAINT return_requests_transport_charge_check
    CHECK (transport_charge_paise IS NULL OR transport_charge_paise >= 0),
  -- A claim can only be a RETURN-type request; an exchange can only be an exchange.
  ADD CONSTRAINT return_requests_category_type_check
    CHECK (request_category IS NULL
           OR (request_category = 'EXCHANGE') = (request_type = 'EXCHANGE')),
  -- The submission is decided by wrong/damaged claims only.
  ADD CONSTRAINT return_requests_issue_category_check
    CHECK (issue_type IS NULL OR request_category = 'WRONG_DAMAGED');

-- Pending-approval queue ordered by the admin deadline.
CREATE INDEX IF NOT EXISTS return_requests_category_status_idx
  ON return_requests (request_category, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS return_requests_pending_deadline_idx
  ON return_requests (admin_approval_deadline) WHERE status = 'REQUESTED';

-- The exact arithmetic used for each refund attempt, for audit.
ALTER TABLE return_refunds
  ADD COLUMN IF NOT EXISTS calculation_snapshot JSONB;
