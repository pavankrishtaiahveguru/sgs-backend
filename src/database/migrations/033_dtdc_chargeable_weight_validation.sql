ALTER TABLE order_shipments
  ADD CONSTRAINT order_shipments_chargeable_weight_positive_check
    CHECK (chargeable_weight_kg IS NULL OR chargeable_weight_kg > 0);
