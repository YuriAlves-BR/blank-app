-- 0012 · Fiscal (Fase 11), Operações (Fase 10) e Jurídico (§6.10).
-- Referências: CLAUDE.md §5.5, §6.8, §6.9, §6.10, V-07, P-16, P-17.
--
-- §6.9: "Layouts e tabelas são artefatos versionados com vigência, jamais
-- constantes de código." Toda tabela fiscal aqui é `configuration_set`.

-- ---------------------------------------------------------------------------
-- Fiscal
-- ---------------------------------------------------------------------------
CREATE TABLE app.tax_withholding (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  beneficiary_party_id uuid REFERENCES app.party(id),
  kind              text NOT NULL CHECK (kind IN ('irrf','inss','iss','pis','cofins','csll')),
  competence        date NOT NULL,
  -- Fato gerador da retenção é o CAIXA (L-11 da sessão zero).
  cash_date         date NOT NULL,
  base_cents        bigint NOT NULL CHECK (base_cents >= 0),
  amount_cents      bigint NOT NULL CHECK (amount_cents >= 0),
  payout_id         uuid REFERENCES app.payout(id),
  calculation_id    uuid NOT NULL,
  calculation_computed_at timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at)
);
SELECT app.enable_tenant_rls('app.tax_withholding');
CREATE INDEX ix_withholding_report
  ON app.tax_withholding (organization_id, beneficiary_party_id, cash_date);

CREATE TABLE app.nfse (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  taker_party_id    uuid REFERENCES app.party(id),
  municipality      text NOT NULL,
  service_code      text NOT NULL,
  competence        date NOT NULL,
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  iss_cents         bigint NOT NULL DEFAULT 0,
  origin_kind       text NOT NULL CHECK (origin_kind IN ('taxa_admin','intermediacao','comissao','outro')),
  origin_id         uuid,
  provider          text NOT NULL,
  number            text,
  verification_code text,
  xml               text,
  state             text NOT NULL DEFAULT 'pendente'
                      CHECK (state IN ('pendente','emitida','rejeitada','cancelada')),
  rejections        jsonb NOT NULL DEFAULT '[]'::jsonb,
  idempotency_key   text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_nfse_idem UNIQUE (organization_id, idempotency_key)
);
SELECT app.enable_tenant_rls('app.nfse');

-- DIMOB (§6.9): validação prévia com relatório de inconsistências POR REGISTRO,
-- antes de gerar o arquivo. O layout vem de configuration_set.
CREATE TABLE app.dimob_run (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  fiscal_year       int  NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100),
  layout_version    text NOT NULL,
  configuration_set_id uuid REFERENCES app.configuration_set(id),
  state             text NOT NULL DEFAULT 'validando' CHECK (state IN (
                      'validando','com_inconsistencias','gerado','entregue','retificado')),
  record_count      int  NOT NULL DEFAULT 0,
  inconsistency_count int NOT NULL DEFAULT 0,
  file_document_id  uuid REFERENCES app.document(id),
  delivered_at      timestamptz,
  receipt_number    text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_dimob_run UNIQUE (legal_entity_id, fiscal_year)
);
SELECT app.enable_tenant_rls('app.dimob_run');

CREATE TABLE app.dimob_record (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  dimob_run_id      uuid NOT NULL REFERENCES app.dimob_run(id) ON DELETE CASCADE,
  contract_id       uuid REFERENCES app.contract(id),
  owner_party_id    uuid REFERENCES app.party(id),
  tenant_party_id   uuid REFERENCES app.party(id),
  property_id       uuid REFERENCES app.property(id),
  monthly_rent      jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"01": cents, …}
  commission_cents  bigint NOT NULL DEFAULT 0,
  tax_cents         bigint NOT NULL DEFAULT 0,
  -- Inconsistências POR REGISTRO, não um erro global (§6.9).
  inconsistencies   jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('app.dimob_record');

CREATE TABLE app.income_report (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  beneficiary_party_id uuid NOT NULL REFERENCES app.party(id),
  fiscal_year       int  NOT NULL,
  gross_cents       bigint NOT NULL DEFAULT 0,
  withheld_cents    bigint NOT NULL DEFAULT 0,
  net_cents         bigint NOT NULL DEFAULT 0,
  detail            jsonb NOT NULL DEFAULT '{}'::jsonb,
  document_id       uuid REFERENCES app.document(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  CONSTRAINT uq_income_report UNIQUE (legal_entity_id, beneficiary_party_id, fiscal_year)
);
SELECT app.enable_tenant_rls('app.income_report');

-- ---------------------------------------------------------------------------
-- Operações — vistoria e manutenção (§6.8)
-- ---------------------------------------------------------------------------
CREATE TABLE app.inspection (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_unit_id  uuid NOT NULL REFERENCES app.property_unit(id),
  contract_id       uuid REFERENCES app.contract(id),
  kind              text NOT NULL CHECK (kind IN ('entrada','saida','periodica')),
  performed_on      date NOT NULL,
  performed_by      text NOT NULL,
  state             text NOT NULL DEFAULT 'rascunho'
                      CHECK (state IN ('rascunho','concluida','contestada','homologada')),
  report_document_id uuid REFERENCES app.document(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid
);
SELECT app.enable_tenant_rls('app.inspection');

CREATE TABLE app.inspection_item (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  inspection_id     uuid NOT NULL REFERENCES app.inspection(id) ON DELETE CASCADE,
  room              text NOT NULL,
  item              text NOT NULL,
  condition         text NOT NULL CHECK (condition IN ('novo','bom','regular','ruim','danificado','ausente')),
  observation       text,
  -- Fotos georreferenciadas e datadas (§6.8).
  photos            jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_inspection_item UNIQUE (inspection_id, room, item)
);
SELECT app.enable_tenant_rls('app.inspection_item');

-- Laudo comparativo entrada × saída, com depreciação por tempo de uso (§6.8).
CREATE TABLE app.inspection_comparison (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  entry_inspection_id uuid NOT NULL REFERENCES app.inspection(id),
  exit_inspection_id  uuid NOT NULL REFERENCES app.inspection(id),
  divergences       jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_liability jsonb NOT NULL DEFAULT '{}'::jsonb,
  depreciation_months int,
  total_cents       bigint NOT NULL DEFAULT 0,
  calculation_id    uuid,
  calculation_computed_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at),
  CONSTRAINT uq_inspection_comparison UNIQUE (entry_inspection_id, exit_inspection_id)
);
SELECT app.enable_tenant_rls('app.inspection_comparison');

CREATE TABLE app.maintenance_ticket (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  property_id       uuid REFERENCES app.property(id),
  contract_id       uuid REFERENCES app.contract(id),
  opened_by_party_id uuid REFERENCES app.party(id),
  title             text NOT NULL,
  description       text NOT NULL,
  category          text NOT NULL,
  priority          text NOT NULL DEFAULT 'normal'
                      CHECK (priority IN ('baixa','normal','alta','emergencia')),
  state             text NOT NULL DEFAULT 'aberto' CHECK (state IN (
                      'aberto','triagem','aguardando_aprovacao','aprovado','cotacao',
                      'ordem_emitida','em_execucao','aguardando_aceite','concluido','recusado','cancelado')),
  -- Responsabilidade contratual: arts. 22 e 23 da Lei 8.245/91 (§6.8).
  liability         text CHECK (liability IN ('locador','locatario','condominio','indefinido')),
  estimated_cents   bigint,
  approved_cents    bigint,
  approved_by       uuid REFERENCES app.app_user(id),
  payable_id        uuid REFERENCES app.payable(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT ck_ticket_target CHECK (num_nonnulls(property_unit_id, property_id) >= 1)
);
SELECT app.enable_tenant_rls('app.maintenance_ticket');
CREATE INDEX ix_ticket_state ON app.maintenance_ticket (organization_id, state, priority);

CREATE TABLE app.maintenance_quote (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  ticket_id         uuid NOT NULL REFERENCES app.maintenance_ticket(id) ON DELETE CASCADE,
  supplier_party_id uuid NOT NULL REFERENCES app.party(id),
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  lead_time_days    int,
  warranty_months   int,
  document_id       uuid REFERENCES app.document(id),
  selected          boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_maintenance_quote UNIQUE (ticket_id, supplier_party_id)
);
SELECT app.enable_tenant_rls('app.maintenance_quote');

-- Alçada de aprovação por valor (§6.8, §10).
CREATE TABLE app.approval_threshold (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  scope             text NOT NULL CHECK (scope IN ('manutencao','pagamento','repasse')),
  max_cents         bigint,             -- NULL = sem teto
  required_role_key text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_approval_threshold UNIQUE (organization_id, scope, required_role_key)
);
SELECT app.enable_tenant_rls('app.approval_threshold');

-- CRM mínimo (§6, Fase 10).
CREATE TABLE app.crm_opportunity (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  party_id          uuid REFERENCES app.party(id),
  broker_party_id   uuid REFERENCES app.party(id),
  kind              text NOT NULL CHECK (kind IN ('locacao','venda')),
  stage             text NOT NULL DEFAULT 'lead' CHECK (stage IN (
                      'lead','visita','proposta','analise','fechado','perdido')),
  amount_cents      bigint,
  lost_reason       text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid
);
SELECT app.enable_tenant_rls('app.crm_opportunity');

-- ---------------------------------------------------------------------------
-- Jurídico (§6.10, P-17). Vínculo obrigatório ao imóvel OU contrato de origem.
-- ---------------------------------------------------------------------------
CREATE TABLE app.legal_case (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  cnj_number        text NOT NULL,
  jurisdiction      text NOT NULL,
  court             text,
  subject           text NOT NULL,
  claim_value_cents bigint,
  phase             text NOT NULL DEFAULT 'inicial',
  contract_id       uuid REFERENCES app.contract(id),
  property_id       uuid REFERENCES app.property(id),
  state             text NOT NULL DEFAULT 'ativo'
                      CHECK (state IN ('ativo','suspenso','arquivado','encerrado')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT ck_legal_origin CHECK (num_nonnulls(contract_id, property_id) >= 1),
  -- Numeração CNJ: NNNNNNN-DD.AAAA.J.TR.OOOO (20 dígitos formatados).
  CONSTRAINT ck_cnj_format
    CHECK (cnj_number ~ '^[0-9]{7}-[0-9]{2}\.[0-9]{4}\.[0-9]\.[0-9]{2}\.[0-9]{4}$'),
  CONSTRAINT uq_legal_case UNIQUE (organization_id, cnj_number)
);
SELECT app.enable_tenant_rls('app.legal_case');

CREATE TABLE app.legal_party (
  legal_case_id uuid NOT NULL REFERENCES app.legal_case(id) ON DELETE CASCADE,
  party_id      uuid NOT NULL REFERENCES app.party(id),
  organization_id uuid NOT NULL REFERENCES app.organization(id),
  role          text NOT NULL CHECK (role IN ('autor','reu','terceiro','assistente')),
  PRIMARY KEY (legal_case_id, party_id, role)
);
SELECT app.enable_tenant_rls('app.legal_party');

CREATE TABLE app.legal_event (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_case_id     uuid NOT NULL REFERENCES app.legal_case(id) ON DELETE CASCADE,
  occurred_on       date NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('andamento','prazo','audiencia','custa','honorario','decisao')),
  description       text NOT NULL,
  deadline_on       date,
  amount_cents      bigint,
  ledger_entry_group uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid
);
SELECT app.enable_tenant_rls('app.legal_event');
CREATE INDEX ix_legal_deadline ON app.legal_event (organization_id, deadline_on)
  WHERE kind = 'prazo';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.tax_withholding','app.nfse','app.dimob_run','app.income_report',
    'app.inspection','app.maintenance_ticket','app.crm_opportunity','app.legal_case','app.legal_event'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.tax_withholding','app.nfse'));
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'app.nfse','app.dimob_run','app.inspection','app.maintenance_ticket',
    'app.crm_opportunity','app.legal_case'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
