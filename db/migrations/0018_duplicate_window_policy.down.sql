ALTER TABLE app.reconciliation_policy
  DROP COLUMN IF EXISTS duplicate_descriptor_similarity,
  DROP COLUMN IF EXISTS duplicate_window_days;
