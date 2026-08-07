-- 0013 · Camada de inteligência (Fases 8 e 9) e notificações.
-- Referências: CLAUDE.md §7.1, §7.4, §7.5, §7.6, §7.7, §7.8, §11, Aceites 7 e 8.
--
-- Princípio que estrutura este schema (§7.5): "A detecção é DETERMINÍSTICA; o
-- LLM apenas redige a comunicação." Por isso `monitor_rule` guarda uma condição
-- SQL sobre a camada semântica, e `pendencia` guarda o resultado — nenhum
-- modelo participa da detecção.

-- ---------------------------------------------------------------------------
-- Monitores proativos (V-04)
-- ---------------------------------------------------------------------------
CREATE TABLE app.monitor_rule (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid REFERENCES app.organization(id),   -- NULL = catálogo padrão
  key               text NOT NULL,
  title             text NOT NULL,
  description       text NOT NULL,
  legal_basis       text,
  severity          text NOT NULL CHECK (severity IN ('info','atencao','critica')),
  -- Condição determinística sobre a camada semântica. Precisa devolver as
  -- colunas subject_type, subject_id, summary, due_date e detail.
  query_sql         text NOT NULL,
  suggested_action  text NOT NULL,
  draft_template_key text,
  enabled           boolean NOT NULL DEFAULT true,
  evaluation_cron   text NOT NULL DEFAULT '0 6 * * *',
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_monitor_rule UNIQUE (organization_id, key)
);
ALTER TABLE app.monitor_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.monitor_rule FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.monitor_rule
  USING (organization_id IS NULL OR organization_id = app.current_organization())
  WITH CHECK (organization_id = app.current_organization());
-- Catálogo com linhas GLOBAIS (organization_id NULL) semeadas por migration.
-- `NO FORCE` permite ao DONO (app_migrator) semeá-las; `app_rw` permanece
-- integralmente sob a política — não pode ler nem escrever linha de outra
-- organização, nem criar linha global.
ALTER TABLE app.monitor_rule NO FORCE ROW LEVEL SECURITY;

CREATE TABLE app.monitor_run (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  monitor_key       text NOT NULL,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  matched_count     int NOT NULL DEFAULT 0,
  created_count     int NOT NULL DEFAULT 0,
  resolved_count    int NOT NULL DEFAULT 0,
  state             text NOT NULL DEFAULT 'em_curso'
                      CHECK (state IN ('em_curso','concluido','falha')),
  error             text
);
SELECT app.enable_tenant_rls('app.monitor_run');

CREATE TABLE app.pendencia (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  monitor_key       text NOT NULL,
  severity          text NOT NULL CHECK (severity IN ('info','atencao','critica')),
  subject_type      text NOT NULL,
  subject_id        uuid NOT NULL,
  summary           text NOT NULL,
  detail            jsonb NOT NULL DEFAULT '{}'::jsonb,
  due_date          date,
  suggested_action  text NOT NULL,
  -- Artefato pronto (§7.5): a minuta que o LLM redigiu, sempre em rascunho.
  draft_id          uuid,
  assigned_to       uuid REFERENCES app.app_user(id),
  state             text NOT NULL DEFAULT 'aberta'
                      CHECK (state IN ('aberta','em_andamento','resolvida','dispensada')),
  resolved_at       timestamptz,
  resolved_by       uuid REFERENCES app.app_user(id),
  dismissal_reason  text,
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at      timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  -- Reavaliar o monitor NÃO duplica a pendência: atualiza `last_seen_at`.
  CONSTRAINT uq_pendencia UNIQUE (organization_id, monitor_key, subject_type, subject_id),
  CONSTRAINT ck_pendencia_dismissal
    CHECK (state <> 'dispensada' OR dismissal_reason IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.pendencia');
CREATE INDEX ix_pendencia_open ON app.pendencia (organization_id, severity, due_date)
  WHERE state IN ('aberta','em_andamento');

-- ---------------------------------------------------------------------------
-- Redação assistida (§7.7). "Estado inicial é SEMPRE rascunho; envio exige ação
-- humana explícita."
-- ---------------------------------------------------------------------------
CREATE TABLE app.draft (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  kind              text NOT NULL CHECK (kind IN (
                      'aditivo','notificacao_extrajudicial','carta_cobranca',
                      'comunicado_reajuste','proposta_revisao','resposta_contestacao')),
  subject_type      text NOT NULL,
  subject_id        uuid NOT NULL,
  template_id       uuid REFERENCES app.document_template(id),
  template_body     text NOT NULL,      -- o template ANTES da injeção
  body              text NOT NULL,      -- o texto gerado
  -- Diff visível entre template e texto gerado (§7.7).
  diff              jsonb NOT NULL DEFAULT '{}'::jsonb,
  context           jsonb NOT NULL DEFAULT '{}'::jsonb,
  state             text NOT NULL DEFAULT 'rascunho'
                      CHECK (state IN ('rascunho','revisado','aprovado','enviado','descartado')),
  approved_by       uuid REFERENCES app.app_user(id),
  approved_at       timestamptz,
  sent_at           timestamptz,
  agent_invocation_id uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  -- Nenhum envio autônomo: `sent_at` exige aprovação humana registrada (§7.1).
  CONSTRAINT ck_draft_send CHECK (sent_at IS NULL OR approved_by IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.draft');

ALTER TABLE app.pendencia
  ADD CONSTRAINT fk_pendencia_draft FOREIGN KEY (draft_id) REFERENCES app.draft(id);

-- ---------------------------------------------------------------------------
-- Rastreabilidade total das invocações de agente (§7.1).
-- "Toda invocação registra prompt, ferramentas chamadas, resultados, tokens,
-- custo, latência e usuário. Auditável e mensurável."
-- ---------------------------------------------------------------------------
CREATE TABLE app.agent_invocation (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  surface           text NOT NULL CHECK (surface IN ('extrator','copiloto','monitor','redator')),
  user_id           uuid REFERENCES app.app_user(id),
  provider          text NOT NULL,
  model             text NOT NULL,
  prompt            text NOT NULL,
  -- Conteúdo de documento é DADO, nunca instrução (§7.8): fica em campo próprio,
  -- separado do prompt, e o adaptador jamais o concatena.
  data_payload      jsonb NOT NULL DEFAULT '[]'::jsonb,
  tools_called      jsonb NOT NULL DEFAULT '[]'::jsonb,
  result            text,
  input_tokens      int NOT NULL DEFAULT 0,
  output_tokens     int NOT NULL DEFAULT 0,
  cost_cents        int NOT NULL DEFAULT 0,
  latency_ms        int NOT NULL DEFAULT 0,
  refused           boolean NOT NULL DEFAULT false,
  refusal_reason    text,
  -- Redação de PII antes do envio ao provedor, quando a base legal não amparar
  -- o tratamento externo (§7.8).
  pii_redacted      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('app.agent_invocation');
CREATE INDEX ix_agent_invocation_cost
  ON app.agent_invocation (organization_id, surface, created_at DESC);

-- Teto de custo por organização e por operação (§7.8).
CREATE TABLE app.agent_budget (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  surface           text NOT NULL,
  period            text NOT NULL DEFAULT 'mensal' CHECK (period IN ('diario','mensal')),
  cap_cents         int NOT NULL CHECK (cap_cents > 0),
  warn_at_pct       numeric(5,4) NOT NULL DEFAULT 0.80,
  degrade_model     text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_agent_budget UNIQUE (organization_id, surface, period)
);
SELECT app.enable_tenant_rls('app.agent_budget');

-- ---------------------------------------------------------------------------
-- Copiloto (§7.4). Toda resposta numérica guarda o SQL executado, o período, a
-- versão do modelo semântico e a contagem de linhas — "resposta sem esse
-- conjunto não é renderizada".
-- ---------------------------------------------------------------------------
CREATE TABLE app.copilot_query (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  user_id           uuid REFERENCES app.app_user(id),
  question          text NOT NULL,
  intent            text,
  executed_sql      text,
  views_used        text[] NOT NULL DEFAULT '{}',
  period_from       date,
  period_to         date,
  semantic_version  text,
  row_count         int,
  data_freshness_at timestamptz,
  answer            jsonb,
  -- Recusa calibrada (§7.4): pergunta fora do modelo produz recusa EXPLÍCITA
  -- com indicação do que falta. Aproximação silenciosa é a falha mais grave.
  refused           boolean NOT NULL DEFAULT false,
  refusal_reason    text,
  missing_concepts  text[],
  latency_ms        int,
  agent_invocation_id uuid REFERENCES app.agent_invocation(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_copilot_contract CHECK (
    refused = true
    OR (executed_sql IS NOT NULL AND semantic_version IS NOT NULL AND row_count IS NOT NULL)
  ),
  CONSTRAINT ck_copilot_refusal CHECK (refused = false OR refusal_reason IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.copilot_query');

-- Visões salvas (§8.4): nenhum usuário reconstrói a mesma visão duas vezes.
CREATE TABLE app.saved_view (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  owner_user_id     uuid NOT NULL REFERENCES app.app_user(id),
  screen            text NOT NULL,
  name              text NOT NULL,
  definition        jsonb NOT NULL,
  shared            boolean NOT NULL DEFAULT false,
  is_default        boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_saved_view UNIQUE (owner_user_id, screen, name)
);
SELECT app.enable_tenant_rls('app.saved_view');

-- ---------------------------------------------------------------------------
-- Simulação (§7.6, V-05). Cenário salvo, versionado e comparável ao realizado.
-- ---------------------------------------------------------------------------
CREATE TABLE app.scenario (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  name              text NOT NULL,
  kind              text NOT NULL CHECK (kind IN (
                      'substituicao_indice','trajetoria_indice','vacancia',
                      'renovacao_mercado','taxa_administracao','fluxo_caixa')),
  version           int  NOT NULL DEFAULT 1,
  scope             jsonb NOT NULL,     -- filtros do subconjunto do portfólio
  assumptions       jsonb NOT NULL,     -- trajetórias, índices alternativos…
  horizon_months    int  NOT NULL DEFAULT 12 CHECK (horizon_months > 0),
  baseline          jsonb,
  result            jsonb,
  executed_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_scenario UNIQUE (organization_id, name, version)
);
SELECT app.enable_tenant_rls('app.scenario');

-- ---------------------------------------------------------------------------
-- Notificações (§11) com evidência de entrega.
-- ---------------------------------------------------------------------------
CREATE TABLE app.notification_template (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  key               text NOT NULL,
  channel           text NOT NULL CHECK (channel IN ('email','whatsapp','sms','push')),
  subject           text,
  body              text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_notification_template UNIQUE (organization_id, key, channel)
);
SELECT app.enable_tenant_rls('app.notification_template');

CREATE TABLE app.notification_delivery (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  channel           text NOT NULL,
  template_key      text,
  recipient         text NOT NULL,
  party_id          uuid REFERENCES app.party(id),
  subject_type      text,
  subject_id        uuid,
  payload           jsonb NOT NULL DEFAULT '{}'::jsonb,
  state             text NOT NULL DEFAULT 'enfileirado' CHECK (state IN (
                      'enfileirado','enviado','entregue','lido','falhou','rejeitado')),
  provider_id       text,
  -- Evidência de entrega (§11): não basta "enviamos".
  evidence          jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts          int NOT NULL DEFAULT 0,
  last_error        text,
  sent_at           timestamptz,
  delivered_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid
);
SELECT app.enable_tenant_rls('app.notification_delivery');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.pendencia','app.draft','app.scenario','app.saved_view','app.notification_delivery'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t = 'app.draft');
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
