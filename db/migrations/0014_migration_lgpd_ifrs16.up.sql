-- 0014 · Migração assistida (V-10), LGPD (§10) e IFRS 16 (V-09) — Fase 12.
-- Referências: CLAUDE.md §5.6, §5.7, §6.1, §6.7, §10, §15.15 · sessão zero C-08.

-- ---------------------------------------------------------------------------
-- Migração assistida (§6.1). O relatório de reconciliação em três blocos é o
-- produto: o terceiro bloco é uma FILA DE TRABALHO, não uma mensagem de erro.
-- ---------------------------------------------------------------------------
CREATE TABLE app.migration_batch (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  name              text NOT NULL,
  source_system     text,
  state             text NOT NULL DEFAULT 'ingestao' CHECK (state IN (
                      'ingestao','inferencia','mapeamento','correlacao','reconciliacao',
                      'ativacao','abertura','concluida','abortada')),
  -- §6.1.7: o encerramento exige que o operador DECLARE o saldo de abertura
  -- conferido. Sem isso a migração não fecha.
  opening_balance_declared boolean NOT NULL DEFAULT false,
  opening_balance_by uuid REFERENCES app.app_user(id),
  opening_balance_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT ck_migration_close CHECK (
    state <> 'concluida' OR (opening_balance_declared AND opening_balance_by IS NOT NULL))
);
SELECT app.enable_tenant_rls('app.migration_batch');

-- Inferência de esquema da planilha (§6.1.3): cabeçalho, tipagem e
-- reconhecimento semântico por coluna, com mapeamento proposto e EDITÁVEL.
CREATE TABLE app.migration_source (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  migration_batch_id uuid NOT NULL REFERENCES app.migration_batch(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('planilha','pdf_contrato','extrato')),
  document_id       uuid REFERENCES app.document(id),
  filename          text NOT NULL,
  row_count         int NOT NULL DEFAULT 0,
  header_row        int,
  inferred_columns  jsonb NOT NULL DEFAULT '[]'::jsonb,
  column_mapping    jsonb NOT NULL DEFAULT '{}'::jsonb,
  mapping_confirmed_by uuid REFERENCES app.app_user(id),
  created_at        timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('app.migration_source');

CREATE TABLE app.migration_record (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  migration_batch_id uuid NOT NULL REFERENCES app.migration_batch(id) ON DELETE CASCADE,
  migration_source_id uuid REFERENCES app.migration_source(id),
  source_row        int,
  target_entity     text NOT NULL,
  payload           jsonb NOT NULL,
  -- Os três blocos do relatório de reconciliação (§6.1.5).
  block             text NOT NULL CHECK (block IN ('confiante','com_ressalva','nao_inferido')),
  issues            jsonb NOT NULL DEFAULT '[]'::jsonb,
  match_key         text,
  match_confidence  numeric(4,3),
  created_entity_id uuid,
  state             text NOT NULL DEFAULT 'pendente'
                      CHECK (state IN ('pendente','importado','corrigido','descartado')),
  resolved_by       uuid REFERENCES app.app_user(id),
  resolved_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('app.migration_record');
CREATE INDEX ix_migration_record_block
  ON app.migration_record (organization_id, migration_batch_id, block, state);

-- ---------------------------------------------------------------------------
-- LGPD (§10). Inventário com base legal DECLARADA POR FINALIDADE.
-- ---------------------------------------------------------------------------
CREATE TABLE app.lgpd_processing (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid REFERENCES app.organization(id),
  purpose           text NOT NULL,
  data_categories   text[] NOT NULL,
  legal_basis       text NOT NULL CHECK (legal_basis IN (
                      'consentimento','obrigacao_legal','execucao_contrato',
                      'exercicio_regular_direitos','legitimo_interesse','protecao_credito')),
  legal_basis_note  text NOT NULL,
  retention_months  int  NOT NULL CHECK (retention_months > 0),
  international_transfer boolean NOT NULL DEFAULT false,
  processor         text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app.lgpd_processing ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lgpd_processing FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.lgpd_processing
  USING (organization_id IS NULL OR organization_id = app.current_organization())
  WITH CHECK (organization_id = app.current_organization());
-- Catálogo com linhas GLOBAIS (organization_id NULL) semeadas por migration.
-- `NO FORCE` permite ao DONO (app_migrator) semeá-las; `app_rw` permanece
-- integralmente sob a política — não pode ler nem escrever linha de outra
-- organização, nem criar linha global.
ALTER TABLE app.lgpd_processing NO FORCE ROW LEVEL SECURITY;

CREATE TABLE app.data_subject_request (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  party_id          uuid NOT NULL REFERENCES app.party(id),
  kind              text NOT NULL CHECK (kind IN (
                      'acesso','correcao','eliminacao','portabilidade','oposicao','revogacao')),
  requested_at      timestamptz NOT NULL DEFAULT now(),
  state             text NOT NULL DEFAULT 'recebida' CHECK (state IN (
                      'recebida','em_analise','atendida','parcialmente_atendida','recusada')),
  -- C-08 da sessão zero: eliminação sob LGPD colide com a retenção de registro
  -- financeiro liquidado. A resolução é pseudonimização com retenção das
  -- chaves, sob obrigação legal e exercício regular de direitos.
  resolution        text,
  retained_under_legal_basis text,
  handled_by        uuid REFERENCES app.app_user(id),
  handled_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT ck_dsr_resolution CHECK (
    state NOT IN ('atendida','parcialmente_atendida','recusada') OR resolution IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.data_subject_request');

-- §15.15: política de retenção documental, com o vínculo de L-12 (documento
-- referenciado por Calculation de crédito não prescrito não é expurgado).
CREATE TABLE app.retention_policy (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid REFERENCES app.organization(id),
  document_type     text NOT NULL,
  retention_months  int  NOT NULL CHECK (retention_months > 0),
  anchor            text NOT NULL CHECK (anchor IN (
                      'criacao','encerramento_contrato','exercicio_fiscal','liquidacao')),
  legal_basis       text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_retention_policy UNIQUE (organization_id, document_type)
);
ALTER TABLE app.retention_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.retention_policy FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.retention_policy
  USING (organization_id IS NULL OR organization_id = app.current_organization())
  WITH CHECK (organization_id = app.current_organization());
-- Catálogo com linhas GLOBAIS (organization_id NULL) semeadas por migration.
-- `NO FORCE` permite ao DONO (app_migrator) semeá-las; `app_rw` permanece
-- integralmente sob a política — não pode ler nem escrever linha de outra
-- organização, nem criar linha global.
ALTER TABLE app.retention_policy NO FORCE ROW LEVEL SECURITY;

-- Documento referenciado por Calculation não é expurgável (L-12 da sessão zero):
-- a fita perderia o elo final. A verificação é uma função, consultada pela
-- rotina de expurgo antes de qualquer remoção.
CREATE FUNCTION app.document_is_purgeable(p_document uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM app.calculation_reference cr
     WHERE cr.ref_type = 'document' AND cr.ref_id = p_document
  ) AND NOT EXISTS (
    SELECT 1 FROM app.document d
     WHERE d.id = p_document
       AND (d.object_locked OR (d.legal_hold_until IS NOT NULL AND d.legal_hold_until > CURRENT_DATE))
  ) AND NOT EXISTS (
    SELECT 1 FROM app.field_value fv WHERE fv.document_id = p_document
  );
$$;

-- ---------------------------------------------------------------------------
-- IFRS 16 (V-09, §5.7) — posição de LOCATÁRIO da organização (`head_lease`).
-- Não é uma flag: é cronograma de passivo, ativo de direito de uso e
-- remensuração por reajuste e por modificação de escopo.
-- ---------------------------------------------------------------------------
CREATE TABLE app.lease_measurement (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  measurement_date  date NOT NULL,
  reason            text NOT NULL CHECK (reason IN (
                      'inicial','remensuracao_indice','modificacao_escopo','remensuracao_prazo')),
  -- Taxa incremental de captação (§5.7), ao ano.
  incremental_rate  numeric(9,6) NOT NULL CHECK (incremental_rate >= 0),
  term_months       int NOT NULL CHECK (term_months > 0),
  fixed_payment_cents bigint NOT NULL CHECK (fixed_payment_cents >= 0),
  renewal_reasonably_certain boolean NOT NULL DEFAULT false,
  liability_cents   bigint NOT NULL,
  rou_asset_cents   bigint NOT NULL,
  calculation_id    uuid NOT NULL,
  calculation_computed_at timestamptz NOT NULL,
  supersedes_id     uuid REFERENCES app.lease_measurement(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at)
);
SELECT app.enable_tenant_rls('app.lease_measurement');

CREATE TABLE app.lease_schedule_line (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  measurement_id    uuid NOT NULL REFERENCES app.lease_measurement(id) ON DELETE CASCADE,
  period_index      int  NOT NULL CHECK (period_index >= 0),
  competence        date NOT NULL,
  opening_liability_cents bigint NOT NULL,
  interest_cents    bigint NOT NULL,
  payment_cents     bigint NOT NULL,
  closing_liability_cents bigint NOT NULL,
  rou_amortization_cents  bigint NOT NULL,
  closing_rou_cents bigint NOT NULL,
  CONSTRAINT uq_lease_schedule UNIQUE (measurement_id, period_index)
);
SELECT app.enable_tenant_rls('app.lease_schedule_line');

-- ---------------------------------------------------------------------------
-- Aluguel variável (V-08, §5.6) e rescisão (§6.7)
-- ---------------------------------------------------------------------------
CREATE TABLE app.revenue_report (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  competence        date NOT NULL,
  declared_cents    bigint NOT NULL CHECK (declared_cents >= 0),
  document_id       uuid REFERENCES app.document(id),
  due_on            date NOT NULL,
  received_at       timestamptz,
  state             text NOT NULL DEFAULT 'pendente'
                      CHECK (state IN ('pendente','recebido','atrasado','contestado')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_revenue_report UNIQUE (contract_id, competence)
);
SELECT app.enable_tenant_rls('app.revenue_report');

CREATE TABLE app.termination (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  requested_on      date NOT NULL,
  effective_on      date NOT NULL,
  initiated_by      text NOT NULL CHECK (initiated_by IN ('locador','locatario','acordo','judicial')),
  state             text NOT NULL DEFAULT 'em_apuracao' CHECK (state IN (
                      'em_apuracao','homologada','quitada','com_saldo_devedor','cancelada')),
  -- Checklist da §6.2: nenhuma rescisão encerra sem estes quatro itens.
  exit_inspection_id uuid REFERENCES app.inspection(id),
  damages_closed    boolean NOT NULL DEFAULT false,
  penalty_homologated boolean NOT NULL DEFAULT false,
  guarantee_settled boolean NOT NULL DEFAULT false,
  utilities_transferred boolean NOT NULL DEFAULT false,
  penalty_cents     bigint,
  open_debt_cents   bigint,
  damages_cents     bigint,
  balance_cents     bigint,
  calculation_id    uuid,
  calculation_computed_at timestamptz,
  quittance_document_id uuid REFERENCES app.document(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at),
  CONSTRAINT uq_termination UNIQUE (contract_id)
);
SELECT app.enable_tenant_rls('app.termination');

-- A guarda da §6.2 (`em_rescisao → encerrado`) é uma FUNÇÃO consultada pelo
-- agregado, espelhando `contract_blocking_pending` para campos.
CREATE FUNCTION app.termination_checklist_pending(p_contract uuid)
RETURNS TABLE (item text) LANGUAGE sql STABLE AS $$
  SELECT unnest(ARRAY[
    CASE WHEN t.exit_inspection_id IS NULL     THEN 'vistoria_de_saida' END,
    CASE WHEN NOT t.damages_closed             THEN 'apuracao_de_danos' END,
    CASE WHEN NOT t.penalty_homologated        THEN 'multa_proporcional_homologada' END,
    CASE WHEN NOT t.guarantee_settled          THEN 'garantia_liberada_ou_executada' END,
    CASE WHEN NOT t.utilities_transferred      THEN 'concessionarias_transferidas' END
  ])
  FROM app.termination t WHERE t.contract_id = p_contract
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.migration_batch','app.data_subject_request','app.lease_measurement',
    'app.revenue_report','app.termination'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.data_subject_request','app.termination'));
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'app.migration_batch','app.data_subject_request','app.revenue_report','app.termination'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

-- Inventário LGPD inicial (§10) — global, aplicável a toda organização.
INSERT INTO app.lgpd_processing
  (organization_id, purpose, data_categories, legal_basis, legal_basis_note, retention_months)
VALUES
  (NULL, 'Execução do contrato de locação',
   ARRAY['identificacao','contato','endereco','financeiro'], 'execucao_contrato',
   'LGPD art. 7º V — tratamento necessário para execução de contrato do qual o titular é parte.', 120),
  (NULL, 'Cobrança e recuperação de crédito',
   ARRAY['identificacao','financeiro','inadimplencia'], 'exercicio_regular_direitos',
   'LGPD art. 7º VI — exercício regular de direitos em processo judicial ou administrativo.', 120),
  (NULL, 'Obrigações fiscais e acessórias (DIMOB, IRRF, NFS-e)',
   ARRAY['identificacao','financeiro'], 'obrigacao_legal',
   'LGPD art. 7º II — cumprimento de obrigação legal pelo controlador.', 60),
  (NULL, 'Análise cadastral e de garantia',
   ARRAY['identificacao','financeiro','patrimonial'], 'protecao_credito',
   'LGPD art. 7º X — proteção do crédito.', 60);

INSERT INTO app.retention_policy
  (organization_id, document_type, retention_months, anchor, legal_basis)
VALUES
  (NULL, 'contrato_locacao', 120, 'encerramento_contrato',
   'Prescrição geral do art. 205 do Código Civil — decisão 15 da sessão zero.'),
  (NULL, 'matricula',        120, 'encerramento_contrato', 'Prova de titularidade.'),
  (NULL, 'recibo',            60, 'exercicio_fiscal',      'Prazo decadencial tributário.'),
  (NULL, 'nota_fiscal',       60, 'exercicio_fiscal',      'Prazo decadencial tributário.'),
  (NULL, 'vistoria',         120, 'encerramento_contrato', 'Prova de estado do imóvel.');

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO app_rw;
