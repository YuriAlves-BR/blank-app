-- 0007 · Financeiro — plano de contas, razão em partida dobrada, AR, liquidação
-- e repasse. Referências: CLAUDE.md §4.6, §5.3, §5.4, §5.5, P-09, P-10, P-13.

CREATE TABLE app.chart_of_account (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  code             text NOT NULL,
  name             text NOT NULL,
  parent_id        uuid REFERENCES app.chart_of_account(id),
  nature           text NOT NULL CHECK (nature IN ('receita','despesa','ativo','passivo','patrimonio')),
  managerial_group text,
  external_mapping text,                        -- plano do escritório contábil (§4.6)
  accepts_entries  boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_coa_code UNIQUE (organization_id, code)
);
SELECT app.enable_tenant_rls('app.chart_of_account');

CREATE TABLE app.cost_center (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  code             text NOT NULL,
  name             text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_cost_center_code UNIQUE (organization_id, code)
);
SELECT app.enable_tenant_rls('app.cost_center');

CREATE TABLE app.bank_account (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id  uuid NOT NULL REFERENCES app.legal_entity(id),
  bank_code        text NOT NULL,
  branch           text NOT NULL,
  number           text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('corrente','poupanca','pagamento')),
  is_escrow        boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_bank_account UNIQUE (legal_entity_id, bank_code, branch, number)
);
SELECT app.enable_tenant_rls('app.bank_account');

-- §4.6 FiscalPeriod: lançamento em período fechado exige permissão específica e
-- gera registro de exceção com justificativa obrigatória.
CREATE TABLE app.fiscal_period (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id  uuid NOT NULL REFERENCES app.legal_entity(id),
  competence       date NOT NULL,
  state            text NOT NULL DEFAULT 'aberto'
                     CHECK (state IN ('aberto','em_fechamento','fechado')),
  closed_at        timestamptz,
  closed_by        uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_fiscal_period UNIQUE (legal_entity_id, competence),
  CONSTRAINT ck_fiscal_period_month CHECK (competence = date_trunc('month', competence)::date)
);
SELECT app.enable_tenant_rls('app.fiscal_period');

CREATE TABLE app.fiscal_period_exception (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  fiscal_period_id uuid NOT NULL REFERENCES app.fiscal_period(id),
  justification    text NOT NULL CHECK (length(btrim(justification)) >= 20),
  authorized_by    uuid NOT NULL REFERENCES app.app_user(id),
  created_at       timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('app.fiscal_period_exception');

-- ---------------------------------------------------------------------------
-- Títulos (§4.6). P-09: contas extras avulsas vinculam-se ao imóvel OU ao
-- contrato, sem criar contrato novo.
-- ---------------------------------------------------------------------------
CREATE TABLE app.receivable (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  contract_id       uuid REFERENCES app.contract(id),
  property_id       uuid REFERENCES app.property(id),
  payer_party_id    uuid NOT NULL REFERENCES app.party(id),
  competence        date NOT NULL,
  due_date          date NOT NULL,
  total_cents       bigint NOT NULL CHECK (total_cents >= 0),
  settled_cents     bigint NOT NULL DEFAULT 0 CHECK (settled_cents >= 0),
  state             text NOT NULL DEFAULT 'rascunho' CHECK (state IN (
                      'rascunho','homologado','emitido','parcial','liquidado','cancelado','renegociado')),
  origin            text NOT NULL DEFAULT 'competencia'
                      CHECK (origin IN ('competencia','avulso','acordo','migrado')),
  idempotency_key   text,
  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT ck_receivable_target CHECK (num_nonnulls(contract_id, property_id) >= 1),
  CONSTRAINT ck_receivable_settled CHECK (settled_cents <= total_cents),
  CONSTRAINT uq_receivable_idem UNIQUE (organization_id, idempotency_key)
);
SELECT app.enable_tenant_rls('app.receivable');
CREATE INDEX ix_receivable_due   ON app.receivable (organization_id, due_date)
  WHERE state IN ('emitido','parcial') AND deleted_at IS NULL;
CREATE INDEX ix_receivable_contract ON app.receivable (contract_id, competence);

-- §4.6 ChargeItem, com as flags que a apuração fiscal e a rescisão consomem.
CREATE TABLE app.charge_item (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid NOT NULL REFERENCES app.organization(id),
  receivable_id      uuid NOT NULL REFERENCES app.receivable(id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN (
                       'aluguel','condominio','iptu','seguro','multa','juros','correcao',
                       'desconto','acrescimo','agua','energia','gas','taxa_admin','outro')),
  description        text NOT NULL,
  amount_cents       bigint NOT NULL,
  installment_n      int,
  installment_total  int,
  incide_irrf        boolean NOT NULL DEFAULT false,
  inclui_na_rescisao boolean NOT NULL DEFAULT true,
  repassavel         boolean NOT NULL DEFAULT true,
  chart_account_id   uuid REFERENCES app.chart_of_account(id),
  -- Regra de ouro (§1.7 / §5.1): número derivado tem procedência.
  calculation_id     uuid,
  calculation_computed_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at),
  CONSTRAINT ck_charge_installment
    CHECK ((installment_n IS NULL) = (installment_total IS NULL)),
  CONSTRAINT ck_charge_installment_range
    CHECK (installment_n IS NULL OR (installment_n >= 1 AND installment_n <= installment_total))
);
SELECT app.enable_tenant_rls('app.charge_item');
CREATE INDEX ix_charge_item_receivable ON app.charge_item (receivable_id);

CREATE TABLE app.charge_instrument (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  receivable_id    uuid NOT NULL REFERENCES app.receivable(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('boleto','pix','debito_automatico','ted','dinheiro')),
  provider         text NOT NULL,
  external_id      text,
  our_number       text,
  digitable_line   text,
  qr_payload       text,
  state            text NOT NULL DEFAULT 'pendente_emissao' CHECK (state IN (
                     'pendente_emissao','registrado','liquidado','baixado','erro')),
  provider_state   text,
  issued_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid
);
SELECT app.enable_tenant_rls('app.charge_instrument');

-- §4.6 Settlement: liquidação total ou parcial com REGRA DE IMPUTAÇÃO explícita.
CREATE TABLE app.settlement (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  receivable_id     uuid NOT NULL REFERENCES app.receivable(id),
  settled_on        date NOT NULL,
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  instrument_id     uuid REFERENCES app.charge_instrument(id),
  imputation_order  text[] NOT NULL,
  calculation_id    uuid,
  calculation_computed_at timestamptz,
  reversal_of_id    uuid REFERENCES app.settlement(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at)
);
SELECT app.enable_tenant_rls('app.settlement');

-- Imputação linha a linha: o locatário que contesta recebe a decomposição (§5.3).
CREATE TABLE app.settlement_allocation (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  settlement_id    uuid NOT NULL REFERENCES app.settlement(id) ON DELETE CASCADE,
  charge_item_id   uuid NOT NULL REFERENCES app.charge_item(id),
  amount_cents     bigint NOT NULL CHECK (amount_cents > 0),
  created_at       timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_tenant_rls('app.settlement_allocation');

-- ---------------------------------------------------------------------------
-- Razão em partida dobrada (§4.6). Estorno é lançamento novo de sinal oposto
-- com referência ao original; nunca UPDATE, nunca DELETE.
-- ---------------------------------------------------------------------------
CREATE TABLE app.ledger_entry (
  id                uuid        NOT NULL DEFAULT gen_random_uuid(),
  posted_at         timestamptz NOT NULL DEFAULT now(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  entry_group_id    uuid NOT NULL,            -- agrupa as pernas que se compensam
  chart_account_id  uuid NOT NULL REFERENCES app.chart_of_account(id),
  cost_center_id    uuid REFERENCES app.cost_center(id),
  property_id       uuid REFERENCES app.property(id),
  contract_id       uuid REFERENCES app.contract(id),
  direction         text NOT NULL CHECK (direction IN ('debito','credito')),
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  competence_date   date NOT NULL,            -- regime de competência
  cash_date         date,                     -- regime de caixa (L-11 sessão zero)
  memo              text,
  receivable_id     uuid REFERENCES app.receivable(id),
  settlement_id     uuid REFERENCES app.settlement(id),
  reversal_of_id    uuid,
  calculation_id    uuid,
  calculation_computed_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  CONSTRAINT pk_ledger_entry PRIMARY KEY (id, posted_at),
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at)
) PARTITION BY RANGE (posted_at);
SELECT app.enable_tenant_rls('app.ledger_entry');
CREATE TABLE app.ledger_entry_default PARTITION OF app.ledger_entry DEFAULT;
SELECT app.ensure_partitions_ahead('app.ledger_entry'::regclass, 12);
CREATE INDEX ix_ledger_group      ON app.ledger_entry (entry_group_id);
CREATE INDEX ix_ledger_competence ON app.ledger_entry (organization_id, legal_entity_id, competence_date);

CREATE TRIGGER trg_ledger_immutable
  BEFORE UPDATE OR DELETE ON app.ledger_entry
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();

-- Partida dobrada: a soma dos débitos iguala a dos créditos por entry_group_id.
-- Deferida, porque as pernas entram em instruções sucessivas.
CREATE FUNCTION app.check_double_entry() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE v_debit bigint; v_credit bigint;
BEGIN
  SELECT COALESCE(SUM(amount_cents) FILTER (WHERE direction = 'debito'), 0),
         COALESCE(SUM(amount_cents) FILTER (WHERE direction = 'credito'), 0)
    INTO v_debit, v_credit
    FROM app.ledger_entry WHERE entry_group_id = NEW.entry_group_id;
  IF v_debit <> v_credit THEN
    RAISE EXCEPTION
      'partida dobrada violada no grupo %: debito % <> credito % (CLAUDE.md §4.6)',
      NEW.entry_group_id, v_debit, v_credit USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_double_entry
  AFTER INSERT ON app.ledger_entry
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.check_double_entry();

-- ---------------------------------------------------------------------------
-- Repasse (§5.4). O demonstrativo é gerado a partir das Calculation, nunca de
-- valores recalculados na renderização — é isso que garante que o PDF enviado
-- ao proprietário e a tela exibam exatamente o mesmo número.
-- ---------------------------------------------------------------------------
CREATE TABLE app.payout (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id),
  beneficiary_id    uuid NOT NULL REFERENCES app.contract_beneficiary(id),
  competence        date NOT NULL,
  net_cents         bigint NOT NULL,
  state             text NOT NULL DEFAULT 'calculado' CHECK (state IN (
                      'calculado','aprovado','pago','bloqueado','cancelado')),
  approved_by       uuid REFERENCES app.app_user(id),
  approved_at       timestamptz,
  paid_at           timestamptz,
  statement_document_id uuid,
  calculation_id    uuid NOT NULL,
  calculation_computed_at timestamptz NOT NULL,
  idempotency_key   text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at),
  CONSTRAINT uq_payout UNIQUE (contract_id, beneficiary_id, competence),
  CONSTRAINT uq_payout_idem UNIQUE (organization_id, idempotency_key)
);
SELECT app.enable_tenant_rls('app.payout');

-- Cada linha da cascata é uma Calculation própria (§5.4).
CREATE TABLE app.payout_line (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  payout_id         uuid NOT NULL REFERENCES app.payout(id) ON DELETE CASCADE,
  ordinal           int  NOT NULL,
  kind              text NOT NULL CHECK (kind IN (
                      'aluguel_bruto','encargo_repassavel','taxa_administracao','encargo_adiantado',
                      'retencao_irrf','desconto','provisao','liquido')),
  label             text NOT NULL,
  amount_cents      bigint NOT NULL,
  calculation_id    uuid NOT NULL,
  calculation_computed_at timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at),
  CONSTRAINT uq_payout_line UNIQUE (payout_id, ordinal)
);
SELECT app.enable_tenant_rls('app.payout_line');

-- P-13: orçado × realizado.
CREATE TABLE app.budget (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid REFERENCES app.legal_entity(id),
  chart_account_id  uuid REFERENCES app.chart_of_account(id),
  cost_center_id    uuid REFERENCES app.cost_center(id),
  property_id       uuid REFERENCES app.property(id),
  competence        date NOT NULL,
  amount_cents      bigint NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz
);
SELECT app.enable_tenant_rls('app.budget');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.chart_of_account','app.cost_center','app.bank_account','app.fiscal_period',
    'app.receivable','app.charge_item','app.charge_instrument','app.settlement',
    'app.payout','app.budget'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.receivable','app.settlement','app.payout'));
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
REVOKE UPDATE, DELETE ON app.ledger_entry FROM app_rw;
