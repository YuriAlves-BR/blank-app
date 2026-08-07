DROP INDEX IF EXISTS app.ix_card_transaction_cost_center;
ALTER TABLE app.card_transaction DROP COLUMN IF EXISTS cost_center_id;
