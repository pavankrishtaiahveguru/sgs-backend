-- Lets a pickup request that Delhivery definitively refused be recorded as
-- FAILED, so it stops blocking new requests while its history is kept.
ALTER TABLE delhivery_pickup_requests
  DROP CONSTRAINT delhivery_pickup_requests_status_check,
  ADD CONSTRAINT delhivery_pickup_requests_status_check
    CHECK (status IN ('REQUESTING', 'CREATED', 'UNKNOWN', 'COMPLETED', 'FAILED'));
