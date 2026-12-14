ALTER TABLE orders
  DROP CONSTRAINT IF EXISTS orders_shipping_status_check;

ALTER TABLE orders
  ALTER COLUMN shipping_status SET DEFAULT 'ORDER_PLACED',
  ADD CONSTRAINT orders_shipping_status_check
    CHECK (shipping_status IN (
      'PENDING', 'ORDER_PLACED', 'CONFIRMED', 'PROCESSING',
      'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'RETURNED'
    ));

CREATE TABLE order_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  status VARCHAR(32) NOT NULL
    CHECK (status IN (
      'PENDING', 'ORDER_PLACED', 'CONFIRMED', 'PROCESSING',
      'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'RETURNED'
    )),
  source VARCHAR(16) NOT NULL
    CHECK (source IN ('SYSTEM', 'ADMIN', 'DELHIVERY')),
  actor_id UUID REFERENCES admins(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  reason TEXT,
  event_timestamp TIMESTAMPTZ NOT NULL,
  source_key VARCHAR(255),
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX order_status_history_source_key_idx
  ON order_status_history (order_id, source_key)
  WHERE source_key IS NOT NULL;
CREATE INDEX order_status_history_order_time_idx
  ON order_status_history (order_id, event_timestamp, created_at);

INSERT INTO order_status_history (
  order_id, status, source, description, event_timestamp, source_key, metadata
)
SELECT id, 'ORDER_PLACED', 'SYSTEM', 'Order placed.',
       created_at, 'legacy-order-placed', '{"backfilled":true}'::JSONB
FROM orders;

INSERT INTO order_status_history (
  order_id, status, source, description, event_timestamp, source_key, metadata
)
SELECT id, shipping_status, 'SYSTEM',
       'Order status recorded before timeline history was introduced.',
       updated_at, 'legacy-current-' || shipping_status,
       '{"backfilled":true,"timestamp_source":"orders.updated_at"}'::JSONB
FROM orders
WHERE shipping_status <> 'ORDER_PLACED';

CREATE TABLE delhivery_pickup_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pickup_location VARCHAR(120) NOT NULL,
  pickup_date DATE NOT NULL,
  pickup_time TIME NOT NULL,
  expected_package_count INTEGER NOT NULL CHECK (expected_package_count > 0),
  status VARCHAR(16) NOT NULL DEFAULT 'REQUESTING'
    CHECK (status IN ('REQUESTING', 'CREATED', 'UNKNOWN', 'COMPLETED')),
  provider_reference VARCHAR(120),
  response_metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX delhivery_pickup_requests_location_status_idx
  ON delhivery_pickup_requests (pickup_location, status, created_at DESC);

CREATE TABLE order_shipments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
  UNIQUE (id, order_id),
  pickup_request_id UUID REFERENCES delhivery_pickup_requests(id) ON DELETE RESTRICT,
  provider VARCHAR(24) NOT NULL DEFAULT 'DELHIVERY'
    CHECK (provider = 'DELHIVERY'),
  external_order_reference VARCHAR(50) NOT NULL UNIQUE,
  shipment_reference VARCHAR(120),
  awb VARCHAR(120) UNIQUE,
  creation_status VARCHAR(16) NOT NULL
    CHECK (creation_status IN ('IN_PROGRESS', 'CREATED', 'UNKNOWN', 'FAILED')),
  shipment_created_at TIMESTAMPTZ,
  pickup_status VARCHAR(16) NOT NULL DEFAULT 'NOT_REQUESTED'
    CHECK (pickup_status IN ('NOT_REQUESTED', 'REQUESTING', 'REQUESTED', 'UNKNOWN', 'COMPLETED')),
  tracking_url TEXT,
  last_synced_at TIMESTAMPTZ,
  latest_status_type VARCHAR(16),
  latest_status VARCHAR(120),
  latest_location VARCHAR(255),
  latest_event_timestamp TIMESTAMPTZ,
  latest_exception_message TEXT,
  last_error TEXT,
  request_fingerprint VARCHAR(64) NOT NULL,
  response_metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX order_shipments_pickup_request_idx
  ON order_shipments (pickup_request_id)
  WHERE pickup_request_id IS NOT NULL;
CREATE INDEX order_shipments_sync_idx
  ON order_shipments (last_synced_at)
  WHERE creation_status = 'CREATED';

CREATE TABLE shipment_tracking_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  shipment_id UUID NOT NULL,
  awb VARCHAR(120) NOT NULL,
  external_event_id VARCHAR(255),
  event_fingerprint VARCHAR(64) NOT NULL UNIQUE,
  delhivery_status_type VARCHAR(16),
  delhivery_status VARCHAR(120) NOT NULL,
  delhivery_event_code VARCHAR(120),
  normalized_status VARCHAR(32),
  location VARCHAR(255),
  event_timestamp TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_exception BOOLEAN NOT NULL DEFAULT FALSE,
  customer_message TEXT,
  raw_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT shipment_tracking_events_shipment_order_fkey
    FOREIGN KEY (shipment_id, order_id)
    REFERENCES order_shipments (id, order_id) ON DELETE RESTRICT
);

CREATE INDEX shipment_tracking_events_order_time_idx
  ON shipment_tracking_events (order_id, event_timestamp DESC);
CREATE INDEX shipment_tracking_events_shipment_order_idx
  ON shipment_tracking_events (shipment_id, order_id);
CREATE INDEX shipment_tracking_events_awb_idx
  ON shipment_tracking_events (awb, event_timestamp DESC);

CREATE TABLE delhivery_unmatched_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  awb VARCHAR(120),
  event_fingerprint VARCHAR(64) NOT NULL UNIQUE,
  reason VARCHAR(120) NOT NULL,
  raw_payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
