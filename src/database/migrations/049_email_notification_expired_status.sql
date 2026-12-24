-- Allow the EXPIRED notification status: a time-sensitive email (for example
-- "out for delivery") that sat in the queue too long is recorded as EXPIRED
-- instead of being sent late. Additive: only widens the allowed values; existing
-- rows and history are untouched. Apply this before deploying the code that
-- writes EXPIRED.
ALTER TABLE email_notifications DROP CONSTRAINT email_notifications_status_check;
ALTER TABLE email_notifications ADD CONSTRAINT email_notifications_status_check
  CHECK (status IN ('PENDING','PROCESSING','ACCEPTED','FAILED','SKIPPED','EXPIRED'));
