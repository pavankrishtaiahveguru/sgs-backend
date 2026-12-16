ALTER TABLE order_status_history
  DROP CONSTRAINT order_status_history_source_check,
  ADD CONSTRAINT order_status_history_source_check
    CHECK (source IN ('SYSTEM', 'ADMIN', 'DELHIVERY', 'DTDC'));
