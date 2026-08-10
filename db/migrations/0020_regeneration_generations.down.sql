DROP INDEX IF EXISTS app.ix_migration_record_block;
CREATE INDEX ix_migration_record_block
  ON app.migration_record (organization_id, migration_batch_id, block, state);

ALTER TABLE app.migration_record DROP COLUMN IF EXISTS generation;
ALTER TABLE app.migration_source DROP COLUMN IF EXISTS generation;

DROP INDEX IF EXISTS app.ix_dimob_record_generation;
ALTER TABLE app.dimob_record DROP COLUMN IF EXISTS generation;
ALTER TABLE app.dimob_run    DROP COLUMN IF EXISTS generation;
