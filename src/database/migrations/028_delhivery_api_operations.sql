CREATE TABLE delhivery_api_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_name VARCHAR(80) NOT NULL,
  request_id UUID NOT NULL,
  request_timestamp TIMESTAMPTZ NOT NULL,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  order_number VARCHAR(50),
  http_method VARCHAR(10),
  endpoint_path VARCHAR(255),
  environment VARCHAR(16) NOT NULL,
  request_payload_sanitized JSONB,
  response_payload_sanitized JSONB,
  http_status SMALLINT,
  success BOOLEAN NOT NULL,
  error_code VARCHAR(120),
  error_message VARCHAR(500),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX delhivery_api_operations_created_at_idx
  ON delhivery_api_operations (created_at DESC);
CREATE INDEX delhivery_api_operations_order_number_created_at_idx
  ON delhivery_api_operations (order_number, created_at DESC);
CREATE INDEX delhivery_api_operations_order_id_created_at_idx
  ON delhivery_api_operations (order_id, created_at DESC);
CREATE INDEX delhivery_api_operations_name_created_at_idx
  ON delhivery_api_operations (operation_name, created_at DESC);
CREATE INDEX delhivery_api_operations_success_created_at_idx
  ON delhivery_api_operations (success, created_at DESC);
