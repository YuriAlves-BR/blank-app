DROP FUNCTION IF EXISTS app.issue_session(uuid, bytea, timestamptz, boolean, inet, text);
DROP FUNCTION IF EXISTS app.resolve_session(bytea);
ALTER TABLE app.organization FORCE ROW LEVEL SECURITY;
ALTER TABLE app.app_user     FORCE ROW LEVEL SECURITY;
ALTER TABLE app.session      FORCE ROW LEVEL SECURITY;
