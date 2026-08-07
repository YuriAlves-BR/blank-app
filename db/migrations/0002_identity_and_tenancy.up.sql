-- 0002 · Organização, LegalEntity, identidade, RBAC e RLS multi-tenant.
-- Referências: CLAUDE.md §3.3.7, §4.1, §13 fase 0/1 · ADR-0003.

-- ---------------------------------------------------------------------------
-- Helper de RLS. Toda tabela de negócio passa por aqui — ausência é reprovada
-- pelo lint de migration (ADR-0001, item 5) e pela suíte de segurança (§12.7).
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.enable_tenant_rls(target regclass, org_column text DEFAULT 'organization_id')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target::text);
  EXECUTE format('ALTER TABLE %s FORCE  ROW LEVEL SECURITY', target::text);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s
       USING (%I = app.current_organization())
       WITH CHECK (%I = app.current_organization())',
    target::text, org_column, org_column);
END;
$$;

-- ---------------------------------------------------------------------------
-- Organização e titularidade (§4.1)
-- ---------------------------------------------------------------------------

CREATE TABLE app.organization (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug         text NOT NULL UNIQUE,
  legal_name   text NOT NULL,
  timezone     text NOT NULL DEFAULT 'America/Sao_Paulo',
  is_synthetic boolean NOT NULL DEFAULT false,   -- §1.4: seed identificado como sintético
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  deleted_at   timestamptz
);
ALTER TABLE app.organization ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.organization FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.organization
  USING (id = app.current_organization()) WITH CHECK (id = app.current_organization());

-- Toda receita, despesa e obrigação fiscal pertence a uma LegalEntity, nunca à
-- Organization (§4.1) — sem isso não há apuração correta em estrutura com
-- múltiplos veículos societários.
CREATE TABLE app.legal_entity (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  kind              text NOT NULL CHECK (kind IN ('pj','pf')),
  legal_name        text NOT NULL,
  trade_name        text,
  tax_id            text NOT NULL,                       -- CNPJ ou CPF, só dígitos
  tax_regime        text CHECK (tax_regime IN ('simples','presumido','real','pf')),
  municipal_reg     text,
  state_reg         text,
  address           jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  CONSTRAINT uq_legal_entity_tax UNIQUE (organization_id, tax_id),
  CONSTRAINT ck_legal_entity_tax_digits CHECK (tax_id ~ '^[0-9]{11}$' OR tax_id ~ '^[0-9]{14}$')
);
SELECT app.enable_tenant_rls('app.legal_entity');
CREATE INDEX ix_legal_entity_org ON app.legal_entity (organization_id) WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- Identidade e RBAC (§3.1 auth, §13 fase 1 absorvida pela fase 0 — sessão zero C)
-- ---------------------------------------------------------------------------

CREATE TABLE app.app_user (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  email            text NOT NULL,
  display_name     text NOT NULL,
  password_hash    text,                       -- Argon2id; nulo quando SSO
  totp_secret_enc  bytea,                      -- cifrado em repouso (§10)
  mfa_enrolled_at  timestamptz,
  status           text NOT NULL DEFAULT 'active'
                     CHECK (status IN ('invited','active','suspended')),
  last_login_at    timestamptz,
  is_synthetic     boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  CONSTRAINT uq_app_user_email UNIQUE (organization_id, email)
);
SELECT app.enable_tenant_rls('app.app_user');

CREATE TABLE app.role (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  key              text NOT NULL,
  name             text NOT NULL,
  permissions      text[] NOT NULL DEFAULT '{}',
  is_system        boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  CONSTRAINT uq_role_key UNIQUE (organization_id, key)
);
SELECT app.enable_tenant_rls('app.role');

CREATE TABLE app.user_role (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  user_id          uuid NOT NULL REFERENCES app.app_user(id),
  role_id          uuid NOT NULL REFERENCES app.role(id),
  -- Escopo opcional: o corretor enxerga apenas a própria carteira (§7.4).
  scope            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  CONSTRAINT uq_user_role UNIQUE (user_id, role_id)
);
SELECT app.enable_tenant_rls('app.user_role');

-- Sessão server-side opaca (§3.1): revogação imediata, sem JWT de longa vida.
CREATE TABLE app.session (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  user_id          uuid NOT NULL REFERENCES app.app_user(id),
  token_hash       bytea NOT NULL UNIQUE,       -- sha256 do token opaco; o token não é persistido
  mfa_satisfied    boolean NOT NULL DEFAULT false,
  ip               inet,
  user_agent       text,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz
);
SELECT app.enable_tenant_rls('app.session');
CREATE INDEX ix_session_user ON app.session (user_id) WHERE revoked_at IS NULL;

-- Idempotência de endpoint mutador (§3.3.4).
CREATE TABLE app.idempotency_key (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  key              text NOT NULL,
  endpoint         text NOT NULL,
  request_hash     bytea NOT NULL,
  response_status  int,
  response_body    jsonb,
  state            text NOT NULL DEFAULT 'in_flight'
                     CHECK (state IN ('in_flight','completed','failed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  CONSTRAINT uq_idempotency UNIQUE (organization_id, endpoint, key)
);
SELECT app.enable_tenant_rls('app.idempotency_key');

-- Outbox transacional (§3.3.5): publicação após commit, consumidor idempotente.
CREATE TABLE app.outbox (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  event_type       text NOT NULL,
  aggregate_type   text NOT NULL,
  aggregate_id     uuid NOT NULL,
  payload          jsonb NOT NULL,
  occurred_at      timestamptz NOT NULL DEFAULT now(),
  published_at     timestamptz,
  attempts         int NOT NULL DEFAULT 0,
  dead_lettered_at timestamptz,
  last_error       text
);
SELECT app.enable_tenant_rls('app.outbox');
CREATE INDEX ix_outbox_pending ON app.outbox (occurred_at)
  WHERE published_at IS NULL AND dead_lettered_at IS NULL;

-- Numeração sem buracos por LegalEntity (L-05 da sessão zero). SEQUENCE do
-- Postgres produz buracos em rollback; recibo e nosso-número não podem tê-los.
CREATE TABLE app.document_sequence (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id  uuid NOT NULL REFERENCES app.legal_entity(id),
  series           text NOT NULL,
  next_number      bigint NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  CONSTRAINT uq_document_sequence UNIQUE (legal_entity_id, series)
);
SELECT app.enable_tenant_rls('app.document_sequence');

-- ---------------------------------------------------------------------------
-- Auditoria e updated_at
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.organization','app.legal_entity','app.app_user','app.role',
    'app.user_role','app.session','app.document_sequence'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.app_user','app.role','app.user_role'));
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Privilégios (ADR-0003, item 4)
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA app, audit TO app_rw;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app TO app_rw;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO app_rw;
-- A trilha é escrita pelo trigger (SECURITY DEFINER, dono = migrator).
-- app_rw pode ler, nunca alterar (§3.3.3).
GRANT SELECT ON audit.audit_log, audit.audit_seal TO app_rw;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.audit_log  FROM app_rw;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.audit_seal FROM app_rw;

-- Role do copiloto: nenhum acesso ao schema transacional (§7.4).
-- Os limites de sessão (statement_timeout, read-only) são atributos de cluster e
-- vivem em db/bootstrap/roles.sql, aplicado por superusuário no provisionamento
-- — migration de schema não deve exigir privilégio de alterar role.
GRANT USAGE ON SCHEMA app TO app_ro_semantic;
REVOKE ALL ON ALL TABLES IN SCHEMA app FROM app_ro_semantic;
