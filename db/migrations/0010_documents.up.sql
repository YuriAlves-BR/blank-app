-- 0010 · Documentos, extração e fila de revisão (Fase 2).
-- Referências: CLAUDE.md §4.5, §6.3, §7.2, §7.3, P-15, P-19, Aceite 2 · ADR-0005.
--
-- Divergência registrada: `pgvector` não está disponível neste ambiente. A busca
-- semântica por cláusula (§7.3) usa full-text em português + trigrama, e a
-- coluna de embedding entra por ALTER quando a extensão existir — a estrutura já
-- está preparada para isso (ver `document_chunk`).

CREATE EXTENSION IF NOT EXISTS pg_trgm  WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;

-- ---------------------------------------------------------------------------
-- Schema declarativo por tipo documental (§7.2).
-- "Adicionar um novo tipo de documento não pode exigir alteração de código do
-- pipeline" — por isso o schema é DADO, em JSON Schema versionado.
-- ---------------------------------------------------------------------------
CREATE TABLE app.document_schema (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid REFERENCES app.organization(id),   -- NULL = schema global
  document_type    text NOT NULL,
  version          int  NOT NULL,
  json_schema      jsonb NOT NULL,
  -- Mapa field_key → { criticality, entity, json_pointer } (§7.2).
  field_map        jsonb NOT NULL,
  valid_range      daterange NOT NULL DEFAULT daterange(CURRENT_DATE, NULL, '[)'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  CONSTRAINT uq_document_schema UNIQUE (organization_id, document_type, version)
);
ALTER TABLE app.document_schema ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.document_schema FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.document_schema
  USING (organization_id IS NULL OR organization_id = app.current_organization())
  WITH CHECK (organization_id = app.current_organization());
-- Catálogo com linhas GLOBAIS (organization_id NULL) semeadas por migration.
-- `NO FORCE` permite ao DONO (app_migrator) semeá-las; `app_rw` permanece
-- integralmente sob a política — não pode ler nem escrever linha de outra
-- organização, nem criar linha global.
ALTER TABLE app.document_schema NO FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Document (§4.5). O arquivo original é IMUTÁVEL; `sha256` deduplica e torna o
-- pipeline idempotente (§6.3).
-- ---------------------------------------------------------------------------
CREATE TABLE app.document (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  sha256            bytea NOT NULL,
  filename          text NOT NULL,
  mime_type         text NOT NULL,
  byte_size         bigint NOT NULL CHECK (byte_size > 0),
  document_type     text NOT NULL,
  storage_key       text NOT NULL,
  storage_version   text,
  -- Object Lock em documento assinado: imutabilidade probatória (§10).
  object_locked     boolean NOT NULL DEFAULT false,
  legal_hold_until  date,

  -- Classificação LGPD (§4.5, §10).
  sensitivity       text NOT NULL DEFAULT 'pessoal'
                      CHECK (sensitivity IN ('publico','interno','pessoal','pessoal_sensivel')),
  legal_basis       text,
  retention_until   date,

  -- Ciclo do §6.3. Falha em qualquer etapa mantém o documento ACESSÍVEL com
  -- estado explícito — documento nunca desaparece por erro de pipeline.
  processing_state  text NOT NULL DEFAULT 'recebido' CHECK (processing_state IN (
                      'recebido','antivirus','validado','parseado','extraido',
                      'em_revisao','concluido','falha_antivirus','falha_tipo',
                      'falha_parsing','falha_extracao')),
  processing_error  text,
  page_count        int,

  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_document_sha UNIQUE (organization_id, sha256)
);
SELECT app.enable_tenant_rls('app.document');
CREATE INDEX ix_document_state ON app.document (organization_id, processing_state)
  WHERE deleted_at IS NULL;
CREATE INDEX ix_document_type  ON app.document (organization_id, document_type);

-- Vínculos polimórficos múltiplos (§4.5): o mesmo documento serve a contrato,
-- imóvel e parte ao mesmo tempo.
CREATE TABLE app.document_link (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  document_id      uuid NOT NULL REFERENCES app.document(id) ON DELETE CASCADE,
  entity           text NOT NULL,
  entity_id        uuid NOT NULL,
  role             text NOT NULL DEFAULT 'anexo',
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  CONSTRAINT uq_document_link UNIQUE (document_id, entity, entity_id, role)
);
SELECT app.enable_tenant_rls('app.document_link');
CREATE INDEX ix_document_link_entity ON app.document_link (organization_id, entity, entity_id);

-- Matriz de documentação obrigatória por imóvel (P-15): tipo × status × validade.
CREATE TABLE app.document_requirement (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  entity            text NOT NULL,
  entity_id         uuid NOT NULL,
  document_type     text NOT NULL,
  required          boolean NOT NULL DEFAULT true,
  responsible_user_id uuid REFERENCES app.app_user(id),
  due_date          date,
  document_id       uuid REFERENCES app.document(id),
  valid_until       date,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_document_requirement UNIQUE (entity, entity_id, document_type)
);
SELECT app.enable_tenant_rls('app.document_requirement');

-- ---------------------------------------------------------------------------
-- DocumentExtraction (§4.5). "Histórico completo preservado; reprocessamento
-- nunca destrói extração anterior."
-- ---------------------------------------------------------------------------
CREATE TABLE app.document_extraction (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  document_id       uuid NOT NULL REFERENCES app.document(id) ON DELETE CASCADE,
  document_schema_id uuid REFERENCES app.document_schema(id),
  model             text NOT NULL,
  model_version     text NOT NULL,
  schema_version    int  NOT NULL,
  raw_result        jsonb NOT NULL,
  normalized_result jsonb NOT NULL,
  cost_cents        int  NOT NULL DEFAULT 0,
  latency_ms        int  NOT NULL DEFAULT 0,
  input_tokens      int  NOT NULL DEFAULT 0,
  output_tokens     int  NOT NULL DEFAULT 0,
  field_count       int  NOT NULL DEFAULT 0,
  rejected_count    int  NOT NULL DEFAULT 0,   -- campos sem citação localizável
  mean_confidence   numeric(4,3),
  state             text NOT NULL DEFAULT 'concluida'
                      CHECK (state IN ('em_curso','concluida','falha')),
  error             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid
);
SELECT app.enable_tenant_rls('app.document_extraction');
CREATE INDEX ix_extraction_document ON app.document_extraction (document_id, created_at DESC);

-- Campo proposto pela extração, ANTES do roteamento por faixa de autonomia.
-- É aqui que a citação obrigatória (§7.2) é exigida.
CREATE TABLE app.extraction_field (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  extraction_id     uuid NOT NULL REFERENCES app.document_extraction(id) ON DELETE CASCADE,
  field_key         text NOT NULL,
  target_entity     text NOT NULL,
  proposed_value    jsonb NOT NULL,
  confidence        numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  page              int  NOT NULL,
  bbox              numeric(10,6)[] NOT NULL,
  snippet           text,
  criticality       text NOT NULL CHECK (criticality IN ('low','material','blocking')),
  -- Roteamento resolvido por `autonomy_policy` (§7.2), não por código.
  routing           text NOT NULL CHECK (routing IN ('auto_commit','review_queue','human_required')),
  state             text NOT NULL DEFAULT 'pendente'
                      CHECK (state IN ('pendente','aceito','corrigido','rejeitado','commitado')),
  resolved_value    jsonb,
  resolved_by       uuid REFERENCES app.app_user(id),
  resolved_at       timestamptz,
  -- Validação sintática e semântica (§6.3): o motivo da recusa é dado, não log.
  validation        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_extraction_bbox CHECK (array_length(bbox, 1) = 4)
);
SELECT app.enable_tenant_rls('app.extraction_field');
CREATE INDEX ix_extraction_field_queue ON app.extraction_field (organization_id, state, criticality)
  WHERE state = 'pendente';

-- ---------------------------------------------------------------------------
-- Cláusulas segmentadas (§7.2, §7.3). A comparação contra o template padrão da
-- organização é o que transforma extração em inteligência jurídica.
-- ---------------------------------------------------------------------------
CREATE TABLE app.clause_template (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  contract_kind    text NOT NULL,
  clause_type      text NOT NULL,
  expected         boolean NOT NULL DEFAULT true,
  reference_text   text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_clause_template UNIQUE (organization_id, contract_kind, clause_type)
);
SELECT app.enable_tenant_rls('app.clause_template');

CREATE TABLE app.document_clause (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  document_id      uuid NOT NULL REFERENCES app.document(id) ON DELETE CASCADE,
  ordinal          int  NOT NULL,
  clause_type      text,
  heading          text,
  body             text NOT NULL,
  page             int,
  bbox             numeric(10,6)[],
  -- Cláusula atípica é SINALIZADA com o trecho e a divergência (§7.2).
  atypical         boolean NOT NULL DEFAULT false,
  divergence       text,
  similarity       numeric(5,4),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_document_clause UNIQUE (document_id, ordinal)
);
SELECT app.enable_tenant_rls('app.document_clause');
-- Busca por cláusula: full-text em português + trigrama. A coluna de embedding
-- entra por ALTER quando `pgvector` estiver disponível (ver cabeçalho).
CREATE INDEX ix_clause_fts  ON app.document_clause
  USING gin (to_tsvector('portuguese', body));
CREATE INDEX ix_clause_trgm ON app.document_clause USING gin (body gin_trgm_ops);

-- Obrigação com prazo extraída da cláusula, alimentando os monitores (§7.3).
CREATE TABLE app.contract_obligation (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  contract_id      uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  clause_id        uuid REFERENCES app.document_clause(id),
  description      text NOT NULL,
  responsible      text NOT NULL CHECK (responsible IN ('locador','locatario','administradora')),
  due_date         date,
  recurrence       text,
  state            text NOT NULL DEFAULT 'pendente'
                     CHECK (state IN ('pendente','cumprida','descumprida','dispensada')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid
);
SELECT app.enable_tenant_rls('app.contract_obligation');

-- ---------------------------------------------------------------------------
-- Assinatura eletrônica (§11, Aceite 3), com trilha de evidências.
-- ---------------------------------------------------------------------------
CREATE TABLE app.signature_envelope (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  document_id      uuid NOT NULL REFERENCES app.document(id),
  contract_id      uuid REFERENCES app.contract(id),
  provider         text NOT NULL,
  external_id      text NOT NULL,
  state            text NOT NULL DEFAULT 'enviado'
                     CHECK (state IN ('enviado','assinado','recusado','expirado','cancelado')),
  require_icp      boolean NOT NULL DEFAULT false,
  signers          jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_trail   jsonb NOT NULL DEFAULT '[]'::jsonb,
  signed_document_id uuid REFERENCES app.document(id),
  signed_sha256    bytea,
  signed_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_signature_external UNIQUE (provider, external_id)
);
SELECT app.enable_tenant_rls('app.signature_envelope');

-- Templates de documento gerado (§7.7 e Aceite 3: "contrato gerado de template").
CREATE TABLE app.document_template (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  key              text NOT NULL,
  title            text NOT NULL,
  kind             text NOT NULL CHECK (kind IN (
                     'contrato','aditivo','notificacao','cobranca','comunicado','proposta','recibo')),
  body             text NOT NULL,      -- placeholders {{caminho.no.contexto}}
  version          int  NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_document_template UNIQUE (organization_id, key, version)
);
SELECT app.enable_tenant_rls('app.document_template');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.document','app.document_link','app.document_requirement','app.document_extraction',
    'app.extraction_field','app.document_clause','app.contract_obligation',
    'app.signature_envelope','app.document_template','app.clause_template'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.document','app.signature_envelope'));
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'app.document','app.document_requirement','app.contract_obligation',
    'app.signature_envelope','app.document_template'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
