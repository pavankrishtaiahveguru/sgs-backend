-- Exchange = same product/variant/quantity replacement. Adds the statuses for
-- the replacement leg and for failed pickup/dispatch. Additive: existing
-- statuses stay valid.
ALTER TABLE return_requests DROP CONSTRAINT IF EXISTS return_requests_status_check;
ALTER TABLE return_requests ADD CONSTRAINT return_requests_status_check CHECK (status IN (
  'REQUESTED','APPROVED','REJECTED','RETURN_PICKUP_PENDING','RETURN_PICKUP_FAILED',
  'RETURN_IN_TRANSIT','RETURN_RECEIVED','INSPECTION_PENDING','INSPECTION_APPROVED',
  'INSPECTION_REJECTED','REFUND_PENDING','REFUND_PROCESSING','REFUNDED',
  'EXCHANGE_REPLACEMENT_PENDING','REPLACEMENT_PROCESSING','REPLACEMENT_SHIPPED',
  'REPLACEMENT_DISPATCH_FAILED','EXCHANGE_COMPLETED','CLOSED'
));
