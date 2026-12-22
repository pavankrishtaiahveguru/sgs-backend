-- Return & Exchange management. Additive only.

CREATE SEQUENCE IF NOT EXISTS return_request_sequence START WITH 100001;

-- Admin-editable, versioned policy. Nothing here is pre-filled: NULL windows
-- mean "not configured" and the business must decide before requests open.
CREATE TABLE return_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version INTEGER NOT NULL UNIQUE,
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  policy_text TEXT NOT NULL DEFAULT '',
  return_window_days INTEGER CHECK (return_window_days IS NULL OR return_window_days BETWEEN 1 AND 365),
  exchange_window_days INTEGER CHECK (exchange_window_days IS NULL OR exchange_window_days BETWEEN 1 AND 365),
  refund_includes_shipping BOOLEAN,
  reverse_shipping_payer VARCHAR(20) CHECK (reverse_shipping_payer IS NULL OR reverse_shipping_payer IN ('CUSTOMER','STORE')),
  exchange_price_difference_mode VARCHAR(30) CHECK (exchange_price_difference_mode IS NULL OR exchange_price_difference_mode IN ('SAME_PRICE_ONLY','COLLECT_DIFFERENCE')),
  excluded_notes TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX return_policies_published_idx ON return_policies (published_at DESC) WHERE is_published;

CREATE TABLE return_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference VARCHAR(30) NOT NULL UNIQUE,
  request_type VARCHAR(10) NOT NULL CHECK (request_type IN ('RETURN','EXCHANGE')),
  status VARCHAR(30) NOT NULL DEFAULT 'REQUESTED' CHECK (status IN (
    'REQUESTED','APPROVED','REJECTED','RETURN_PICKUP_PENDING','RETURN_IN_TRANSIT',
    'RETURN_RECEIVED','INSPECTION_PENDING','INSPECTION_APPROVED','INSPECTION_REJECTED',
    'REFUND_PENDING','REFUND_PROCESSING','REFUNDED',
    'EXCHANGE_REPLACEMENT_PENDING','EXCHANGE_COMPLETED','CLOSED'
  )),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reason_code VARCHAR(40) NOT NULL,
  comments TEXT NOT NULL DEFAULT '',
  policy_id UUID REFERENCES return_policies(id),
  policy_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  rejection_reason TEXT,
  customer_message TEXT,
  replacement_order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  CHECK (status <> 'REJECTED' OR rejection_reason IS NOT NULL)
);
CREATE INDEX return_requests_order_idx ON return_requests (order_id);
CREATE INDEX return_requests_user_idx ON return_requests (user_id, requested_at DESC);
CREATE INDEX return_requests_status_idx ON return_requests (status, request_type);
CREATE UNIQUE INDEX return_requests_replacement_order_uidx
  ON return_requests (replacement_order_id) WHERE replacement_order_id IS NOT NULL;

CREATE TABLE return_request_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES return_requests(id) ON DELETE CASCADE,
  order_item_id UUID NOT NULL REFERENCES order_items(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  replacement_product_id UUID,
  replacement_variant_id UUID,
  replacement_unit_price NUMERIC(12,2) CHECK (replacement_unit_price IS NULL OR replacement_unit_price >= 0),
  UNIQUE (request_id, order_item_id)
);
CREATE INDEX return_request_items_order_item_idx ON return_request_items (order_item_id);

-- Guard: the same quantity can never be claimed twice by active/completed requests.
CREATE OR REPLACE FUNCTION return_items_quantity_guard() RETURNS trigger AS $$
DECLARE
  ordered INTEGER;
  claimed INTEGER;
BEGIN
  SELECT quantity INTO ordered FROM order_items WHERE id = NEW.order_item_id FOR UPDATE;
  SELECT COALESCE(SUM(i.quantity), 0) INTO claimed
  FROM return_request_items i
  JOIN return_requests r ON r.id = i.request_id
  WHERE i.order_item_id = NEW.order_item_id
    AND i.id <> NEW.id
    AND r.status <> 'REJECTED';
  IF claimed + NEW.quantity > ordered THEN
    RAISE EXCEPTION 'return quantity exceeds ordered quantity' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER return_items_quantity_guard_trg
  BEFORE INSERT OR UPDATE OF quantity ON return_request_items
  FOR EACH ROW EXECUTE FUNCTION return_items_quantity_guard();

CREATE TABLE return_request_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES return_requests(id) ON DELETE CASCADE,
  event_type VARCHAR(40) NOT NULL,
  from_status VARCHAR(30),
  to_status VARCHAR(30),
  actor_type VARCHAR(15) NOT NULL CHECK (actor_type IN ('CUSTOMER','ADMIN','SYSTEM','RAZORPAY')),
  actor_id UUID,
  note TEXT,
  customer_visible BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX return_request_events_request_idx ON return_request_events (request_id, created_at);

-- Manual return shipment. No reverse-pickup API is verified for any courier.
CREATE TABLE return_shipments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES return_requests(id) ON DELETE CASCADE,
  mode VARCHAR(10) NOT NULL DEFAULT 'MANUAL' CHECK (mode IN ('MANUAL')),
  carrier VARCHAR(20) NOT NULL CHECK (carrier IN ('DELHIVERY','DTDC','RAPIDO','CUSTOMER_SELF','OTHER')),
  tracking_number VARCHAR(80),
  status VARCHAR(20) NOT NULL DEFAULT 'PICKUP_ARRANGED' CHECK (status IN ('PICKUP_ARRANGED','PICKED_UP','IN_TRANSIT','RECEIVED','CANCELLED')),
  instructions TEXT,
  created_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX return_shipments_active_uidx ON return_shipments (request_id) WHERE status <> 'CANCELLED';
CREATE UNIQUE INDEX return_shipments_tracking_uidx
  ON return_shipments (carrier, tracking_number) WHERE tracking_number IS NOT NULL AND status <> 'CANCELLED';

CREATE TABLE return_inspections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE REFERENCES return_requests(id) ON DELETE CASCADE,
  outcome VARCHAR(10) NOT NULL CHECK (outcome IN ('APPROVED','REJECTED')),
  notes TEXT NOT NULL DEFAULT '',
  inspected_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  inspected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE return_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES return_requests(id) ON DELETE RESTRICT,
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  razorpay_payment_id VARCHAR(80) NOT NULL,
  razorpay_refund_id VARCHAR(80) UNIQUE,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  status VARCHAR(15) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSING','PROCESSED','FAILED','UNKNOWN')),
  idempotency_key VARCHAR(100) NOT NULL UNIQUE,
  failure_reason TEXT,
  gateway_status VARCHAR(30),
  created_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX return_refunds_request_idx ON return_refunds (request_id);
CREATE INDEX return_refunds_payment_idx ON return_refunds (payment_id);
-- At most one in-flight refund per request: blocks duplicate clicks at the DB level.
CREATE UNIQUE INDEX return_refunds_inflight_uidx
  ON return_refunds (request_id) WHERE status IN ('PENDING','PROCESSING','UNKNOWN');

-- Guard: refunds that are not FAILED can never exceed the captured amount.
CREATE OR REPLACE FUNCTION return_refund_amount_guard() RETURNS trigger AS $$
DECLARE
  captured BIGINT;
  committed BIGINT;
BEGIN
  IF NEW.status = 'FAILED' THEN RETURN NEW; END IF;
  SELECT gateway_amount_paise INTO captured FROM payments WHERE id = NEW.payment_id FOR UPDATE;
  SELECT COALESCE(SUM(amount_paise), 0) INTO committed
  FROM return_refunds
  WHERE payment_id = NEW.payment_id AND status <> 'FAILED' AND id <> NEW.id;
  IF captured IS NULL OR committed + NEW.amount_paise > captured THEN
    RAISE EXCEPTION 'refund exceeds captured payment amount' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER return_refund_amount_guard_trg
  BEFORE INSERT OR UPDATE OF amount_paise, status ON return_refunds
  FOR EACH ROW EXECUTE FUNCTION return_refund_amount_guard();

ALTER TABLE orders ADD COLUMN IF NOT EXISTS exchange_request_id UUID REFERENCES return_requests(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_exchange_request_uidx ON orders (exchange_request_id) WHERE exchange_request_id IS NOT NULL;
