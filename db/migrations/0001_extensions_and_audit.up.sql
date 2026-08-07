-- 0001 · Extensões, schemas, contexto de tenant e trilha de auditoria append-only.
-- Referências: CLAUDE.md §3.3.3, §3.3.7, §10 · ADR-0003, ADR-0007.

-- Schema explícito nas extensões: o trigger de auditoria roda SECURITY DEFINER
-- com search_path fixo (evita sequestro de função), então toda função de
-- extensão que ele usa é referenciada de forma qualificada.
CREATE EXTENSION IF NOT EXISTS pgcrypto   WITH SCHEMA public;  -- digest
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;  -- EXCLUDE uuid + daterange

CREATE SCHEMA IF NOT EXISTS app;
CREATE SCHEMA IF NOT EXISTS audit;

-- ---------------------------------------------------------------------------
-- Contexto de execução (ADR-0003). Sempre lido com o segundo argumento `true`,
-- que devolve NULL quando a variável não foi definida: consulta sem contexto de
-- organização enxerga zero linhas — vazio, não erro (§3.3.7).
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.current_organization() RETURNS uuid
  LANGUAGE sql STABLE AS $$
    SELECT NULLIF(current_setting('app.organization_id', true), '')::uuid
$$;

CREATE FUNCTION app.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE AS $$
    SELECT NULLIF(current_setting('app.user_id', true), '')::uuid
$$;

CREATE FUNCTION app.current_actor_kind() RETURNS text
  LANGUAGE sql STABLE AS $$
    SELECT COALESCE(NULLIF(current_setting('app.actor_kind', true), ''), 'system')
$$;

CREATE FUNCTION app.current_request_id() RETURNS text
  LANGUAGE sql STABLE AS $$
    SELECT NULLIF(current_setting('app.request_id', true), '')
$$;

-- L-08 da sessão zero: proibido `::date` direto sobre timestamptz. Toda conversão
-- instante → data de negócio passa por aqui, com o fuso declarado.
CREATE FUNCTION app.business_date(ts timestamptz) RETURNS date
  LANGUAGE sql IMMUTABLE AS $$
    SELECT (ts AT TIME ZONE 'America/Sao_Paulo')::date
$$;

-- ---------------------------------------------------------------------------
-- Trilha de auditoria (ADR-0007). Particionada por mês, append-only garantido
-- por privilégio, com hash de integridade por linha. O encadeamento entre linhas
-- é produzido pelo processo de selagem (tabela audit.audit_seal), evitando a
-- serialização por organização que um prev_hash síncrono imporia a toda escrita.
-- ---------------------------------------------------------------------------

CREATE TABLE audit.audit_log (
  id               bigint GENERATED ALWAYS AS IDENTITY,
  organization_id  uuid,
  changed_at       timestamptz  NOT NULL DEFAULT clock_timestamp(),
  table_name       text         NOT NULL,
  record_id        uuid,
  operation        text         NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
  changed_by       uuid,
  actor_kind       text         NOT NULL CHECK (actor_kind IN ('user','system','agent','migration')),
  request_id       text,
  diff             jsonb        NOT NULL DEFAULT '{}'::jsonb,
  old_row          jsonb,
  new_row          jsonb,
  row_hash         bytea        NOT NULL,
  PRIMARY KEY (id, changed_at)
) PARTITION BY RANGE (changed_at);

CREATE INDEX ix_audit_log_org_time   ON audit.audit_log (organization_id, changed_at DESC);
CREATE INDEX ix_audit_log_record     ON audit.audit_log (table_name, record_id, changed_at DESC);
CREATE INDEX ix_audit_log_actor      ON audit.audit_log (changed_by, changed_at DESC);

-- Selagem: cada selo cobre um intervalo de ids e encadeia com o anterior.
-- Alteração ou remoção de qualquer linha coberta quebra o selo de forma detectável.
CREATE TABLE audit.audit_seal (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id  uuid         NOT NULL,
  sealed_at        timestamptz  NOT NULL DEFAULT now(),
  from_id          bigint       NOT NULL,
  to_id            bigint       NOT NULL,
  row_count        bigint       NOT NULL,
  digest           bytea        NOT NULL,
  prev_seal_digest bytea,
  CHECK (to_id >= from_id)
);
CREATE INDEX ix_audit_seal_org ON audit.audit_seal (organization_id, id DESC);

-- Criação de partições mensais. Idempotente.
CREATE FUNCTION app.ensure_month_partition(parent regclass, month date)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  start_ts date := date_trunc('month', month)::date;
  end_ts   date := (date_trunc('month', month) + interval '1 month')::date;
  nsp      text;
  rel      text;
  part     text;
BEGIN
  -- Schema e nome vêm do catálogo, nunca de split sobre `parent::text`: a
  -- renderização de regclass omite o schema quando ele está no search_path,
  -- e o split silenciosamente produziria um nome errado.
  SELECT n.nspname, c.relname INTO nsp, rel
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.oid = parent;

  part := format('%s_%s', rel, to_char(start_ts, 'YYYYMM'));

  IF to_regclass(format('%I.%I', nsp, part)) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE %I.%I PARTITION OF %I.%I FOR VALUES FROM (%L) TO (%L)',
      nsp, part, nsp, rel, start_ts, end_ts);
  END IF;
END;
$$;

-- Partição de escape: nada se perde por ausência de partição futura.
CREATE TABLE audit.audit_log_default PARTITION OF audit.audit_log DEFAULT;

-- ---------------------------------------------------------------------------
-- O trigger genérico. SECURITY DEFINER com search_path fixado (evita sequestro
-- de função por schema no caminho de busca do chamador).
-- ---------------------------------------------------------------------------

CREATE FUNCTION audit.record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, app, pg_catalog AS $$
DECLARE
  v_old      jsonb;
  v_new      jsonb;
  v_diff     jsonb := '{}'::jsonb;
  v_org      uuid;
  v_id       uuid;
  v_sensitive boolean := COALESCE(TG_ARGV[0] = 'sensitive', false);
  k          text;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN v_new := to_jsonb(NEW); END IF;

  v_org := COALESCE((v_new ->> 'organization_id')::uuid, (v_old ->> 'organization_id')::uuid);
  v_id  := COALESCE((v_new ->> 'id')::uuid,              (v_old ->> 'id')::uuid);

  IF TG_OP = 'UPDATE' THEN
    -- Diff mínimo: apenas as chaves efetivamente alteradas (ADR-0007, item 2).
    FOR k IN SELECT jsonb_object_keys(v_new) LOOP
      IF v_new -> k IS DISTINCT FROM v_old -> k
         AND k NOT IN ('updated_at', 'updated_by') THEN
        v_diff := v_diff || jsonb_build_object(k, jsonb_build_object('from', v_old -> k, 'to', v_new -> k));
      END IF;
    END LOOP;
    IF v_diff = '{}'::jsonb THEN
      RETURN NULL;  -- nada mudou de fato; não polui a trilha
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    v_diff := jsonb_build_object('__created', true);
  ELSE
    v_diff := jsonb_build_object('__deleted', true);
  END IF;

  INSERT INTO audit.audit_log (
    organization_id, table_name, record_id, operation, changed_by, actor_kind,
    request_id, diff, old_row, new_row, row_hash)
  VALUES (
    v_org,
    TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME,
    v_id,
    TG_OP,
    app.current_user_id(),
    app.current_actor_kind(),
    app.current_request_id(),
    v_diff,
    CASE WHEN v_sensitive THEN v_old END,
    CASE WHEN v_sensitive THEN v_new END,
    public.digest(
      coalesce(v_org::text,'') || '|' || TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME || '|' ||
      coalesce(v_id::text,'')  || '|' || TG_OP || '|' || v_diff::text,
      'sha256')
  );

  RETURN NULL;  -- AFTER trigger
END;
$$;

-- Anexa auditoria a uma tabela. `sensitive` guarda a linha completa (§ADR-0007).
CREATE FUNCTION app.attach_audit(target regclass, sensitive boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format(
    'CREATE TRIGGER trg_audit AFTER INSERT OR UPDATE OR DELETE ON %s
       FOR EACH ROW EXECUTE FUNCTION audit.record(%L)',
    target::text, CASE WHEN sensitive THEN 'sensitive' ELSE 'minimal' END);
END;
$$;

-- Append-only por privilégio, não por convenção (§3.3.3: não deletável por
-- nenhum papel). O INSERT ocorre via trigger SECURITY DEFINER, cujo dono é o
-- migrator; app_rw jamais escreve diretamente.
REVOKE ALL ON audit.audit_log  FROM PUBLIC;
REVOKE ALL ON audit.audit_seal FROM PUBLIC;

CREATE FUNCTION app.set_updated_at() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  NEW.updated_by := COALESCE(app.current_user_id(), NEW.updated_by);
  RETURN NEW;
END;
$$;

-- Manutenção de partições. Executada pelo migrator (`pnpm db:partitions`), nunca
-- pelo role da aplicação: `app_rw` não tem CREATE no schema, e caminho de
-- escrita que executa DDL é um vetor de indisponibilidade.
CREATE FUNCTION app.ensure_partitions_ahead(parent regclass, months int DEFAULT 12)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE i int; created int := 0;
BEGIN
  FOR i IN -1..months LOOP
    PERFORM app.ensure_month_partition(
      parent, (date_trunc('month', now()) + (i || ' months')::interval)::date);
    created := created + 1;
  END LOOP;
  RETURN created;
END;
$$;

SELECT app.ensure_partitions_ahead('audit.audit_log'::regclass, 12);
