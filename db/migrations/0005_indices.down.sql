DROP TABLE IF EXISTS app.index_collection_run;
DROP TRIGGER IF EXISTS trg_index_publication_immutable ON app.index_publication;
DROP FUNCTION IF EXISTS app.index_publication_immutable();
DROP TABLE IF EXISTS app.index_publication;
DROP TABLE IF EXISTS app.economic_index;
