-- Transactional email outbox, delivery log and admin-editable template copy.
CREATE TABLE email_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key VARCHAR(200) NOT NULL UNIQUE,
  template_key VARCHAR(60) NOT NULL,
  recipient_type VARCHAR(10) NOT NULL DEFAULT 'CUSTOMER' CHECK (recipient_type IN ('CUSTOMER','ADMIN','TEST')),
  recipient_email VARCHAR(254),
  subject VARCHAR(300),
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  request_id UUID REFERENCES return_requests(id) ON DELETE SET NULL,
  refund_id UUID REFERENCES return_refunds(id) ON DELETE SET NULL,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- PENDING: queued. PROCESSING: claimed by a worker. ACCEPTED: the provider
  -- accepted the message (this is NOT proof of delivery). FAILED: gave up or
  -- awaiting retry. SKIPPED: deliberately not sent.
  status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSING','ACCEPTED','FAILED','SKIPPED')),
  skip_reason VARCHAR(40),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  provider VARCHAR(20),
  provider_message_id VARCHAR(200),
  last_error VARCHAR(300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX email_notifications_due_idx ON email_notifications (next_attempt_at) WHERE status IN ('PENDING','FAILED');
CREATE INDEX email_notifications_order_idx ON email_notifications (order_id, created_at DESC);
CREATE INDEX email_notifications_request_idx ON email_notifications (request_id, created_at DESC);
CREATE INDEX email_notifications_status_idx ON email_notifications (status, created_at DESC);

CREATE TABLE email_templates (
  template_key VARCHAR(60) PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  subject VARCHAR(200),
  intro VARCHAR(1000),
  updated_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
