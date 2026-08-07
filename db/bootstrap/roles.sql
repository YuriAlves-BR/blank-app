-- Provisionamento de cluster. Aplicado por superusuário, uma única vez, ANTES
-- das migrations. Não é migration de schema: altera atributos de role, que são
-- objetos de cluster.
--
--   psql -U postgres -f db/bootstrap/roles.sql
--
-- Referências: CLAUDE.md §7.4 · ADR-0003 item 4.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_migrator') THEN
    CREATE ROLE app_migrator LOGIN PASSWORD 'dev';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    CREATE ROLE app_rw LOGIN PASSWORD 'dev';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_ro_semantic') THEN
    CREATE ROLE app_ro_semantic LOGIN PASSWORD 'dev';
  END IF;
END $$;

-- Execução blindada do copiloto (§7.4). Estes limites não dependem do
-- comportamento do modelo nem do código da aplicação.
ALTER ROLE app_ro_semantic SET statement_timeout = '15s';
ALTER ROLE app_ro_semantic SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE app_ro_semantic SET default_transaction_read_only = on;
ALTER ROLE app_ro_semantic SET search_path = semantic;

-- A aplicação nunca cria objetos.
ALTER ROLE app_rw SET search_path = app, semantic, public;
