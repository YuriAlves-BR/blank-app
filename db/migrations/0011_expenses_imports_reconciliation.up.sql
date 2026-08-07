-- 0011 · Despesas, cartão, importação e conciliação (Fases 6 e 7, V-06).
-- Referências: CLAUDE.md §4.6, §6.5, P-11, Aceite 5.

-- ---------------------------------------------------------------------------
-- A pagar, com rateio (§6.5 "lançamento manual").
-- ---------------------------------------------------------------------------
CREATE TABLE app.payable (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  supplier_party_id uuid REFERENCES app.party(id),
  chart_account_id  uuid REFERENCES app.chart_of_account(id),
  cost_center_id    uuid REFERENCES app.cost_center(id),
  description       text NOT NULL,
  competence        date NOT NULL,
  due_date          date NOT NULL,
  cash_date         date,
  total_cents       bigint NOT NULL CHECK (total_cents >= 0),
  paid_cents        bigint NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  state             text NOT NULL DEFAULT 'previsto' CHECK (state IN (
                      'previsto','aprovado','pago','cancelado')),
  -- Flag `reembolsável` com contrato de destino (§6.5).
  reimbursable      boolean NOT NULL DEFAULT false,
  reimburse_contract_id uuid REFERENCES app.contract(id),
  document_id       uuid REFERENCES app.document(id),
  -- Alçada por valor (§10 "segregação de funções"): quem lança não aprova.
  approved_by       uuid REFERENCES app.app_user(id),
  approved_at       timestamptz,
  idempotency_key   text,
  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT ck_payable_paid CHECK (paid_cents <= total_cents),
  CONSTRAINT ck_payable_reimburse
    CHECK (reimbursable = false OR reimburse_contract_id IS NOT NULL),
  -- Segregação de funções: o aprovador não pode ser quem lançou.
  CONSTRAINT ck_payable_segregation CHECK (approved_by IS NULL OR approved_by <> created_by),
  CONSTRAINT uq_payable_idem UNIQUE (organization_id, idempotency_key)
);
SELECT app.enable_tenant_rls('app.payable');
CREATE INDEX ix_payable_due ON app.payable (organization_id, due_date)
  WHERE state IN ('previsto','aprovado') AND deleted_at IS NULL;

-- Rateio por imóvel, contrato, LegalEntity ou centro de custo (§6.5).
CREATE TABLE app.cost_allocation (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  payable_id        uuid REFERENCES app.payable(id) ON DELETE CASCADE,
  card_transaction_id uuid,
  property_id       uuid REFERENCES app.property(id),
  contract_id       uuid REFERENCES app.contract(id),
  legal_entity_id   uuid REFERENCES app.legal_entity(id),
  cost_center_id    uuid REFERENCES app.cost_center(id),
  percent           numeric(9,6) CHECK (percent IS NULL OR (percent > 0 AND percent <= 1)),
  amount_cents      bigint NOT NULL,
  calculation_id    uuid,
  calculation_computed_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at),
  CONSTRAINT ck_allocation_target CHECK (num_nonnulls(payable_id, card_transaction_id) = 1),
  CONSTRAINT ck_allocation_dimension
    CHECK (num_nonnulls(property_id, contract_id, legal_entity_id, cost_center_id) >= 1)
);
SELECT app.enable_tenant_rls('app.cost_allocation');

-- ---------------------------------------------------------------------------
-- Cartão de crédito como cidadão de primeira classe (V-06).
-- ---------------------------------------------------------------------------
CREATE TABLE app.credit_card (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id  uuid NOT NULL REFERENCES app.legal_entity(id),
  issuer           text NOT NULL,
  brand            text NOT NULL,
  last4            text NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  holder_name      text NOT NULL,
  closing_day      int  NOT NULL CHECK (closing_day BETWEEN 1 AND 31),
  due_day          int  NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  bank_account_id  uuid REFERENCES app.bank_account(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz
);
SELECT app.enable_tenant_rls('app.credit_card');

CREATE TABLE app.card_invoice (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES app.organization(id),
  credit_card_id   uuid NOT NULL REFERENCES app.credit_card(id),
  competence       date NOT NULL,
  closing_date     date NOT NULL,
  due_date         date NOT NULL,
  total_cents      bigint NOT NULL,
  -- §8.5: "a fatura só fecha com diferença zero".
  classified_cents bigint NOT NULL DEFAULT 0,
  state            text NOT NULL DEFAULT 'aberta'
                     CHECK (state IN ('aberta','em_classificacao','conferida','fechada','paga')),
  document_id      uuid REFERENCES app.document(id),
  payable_id       uuid REFERENCES app.payable(id),
  closed_at        timestamptz,
  closed_by        uuid REFERENCES app.app_user(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_card_invoice UNIQUE (credit_card_id, competence)
);
SELECT app.enable_tenant_rls('app.card_invoice');

CREATE TABLE app.card_transaction (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  card_invoice_id   uuid NOT NULL REFERENCES app.card_invoice(id) ON DELETE CASCADE,
  posted_on         date NOT NULL,
  descriptor_raw    text NOT NULL,
  descriptor_clean  text NOT NULL,     -- descritor normalizado (§6.5)
  amount_cents      bigint NOT NULL,
  installment_n     int,
  installment_total int,
  kind              text NOT NULL DEFAULT 'compra'
                      CHECK (kind IN ('compra','estorno','iof','juros','anuidade','pagamento')),
  supplier_party_id uuid REFERENCES app.party(id),
  chart_account_id  uuid REFERENCES app.chart_of_account(id),
  -- Classificação em cascata (§6.5): regra > memória > LLM, nesta ordem.
  classification_source text CHECK (classification_source IN ('regra','memoria','llm','manual')),
  classification_confidence numeric(4,3),
  classified_by     uuid REFERENCES app.app_user(id),
  classified_at     timestamptz,
  dedup_hash        bytea NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT ck_card_installment CHECK ((installment_n IS NULL) = (installment_total IS NULL)),
  CONSTRAINT uq_card_transaction UNIQUE (card_invoice_id, dedup_hash)
);
SELECT app.enable_tenant_rls('app.card_transaction');

-- ---------------------------------------------------------------------------
-- Importação de extrato e fatura (§6.5). "Nunca descarte silencioso."
-- ---------------------------------------------------------------------------
CREATE TABLE app.import_batch (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  source_kind       text NOT NULL CHECK (source_kind IN (
                      'ofx','csv','cnab240','cnab400','pdf_fatura','open_finance','planilha')),
  detected_format   text,
  bank_account_id   uuid REFERENCES app.bank_account(id),
  credit_card_id    uuid REFERENCES app.credit_card(id),
  document_id       uuid REFERENCES app.document(id),
  file_sha256       bytea NOT NULL,
  line_count        int  NOT NULL DEFAULT 0,
  parsed_count      int  NOT NULL DEFAULT 0,
  -- Relatório de linhas não parseadas — obrigatório, nunca descartado (§6.5).
  unparsed          jsonb NOT NULL DEFAULT '[]'::jsonb,
  state             text NOT NULL DEFAULT 'recebido'
                      CHECK (state IN ('recebido','parseado','importado','falha')),
  error             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  CONSTRAINT uq_import_batch UNIQUE (organization_id, file_sha256)
);
SELECT app.enable_tenant_rls('app.import_batch');

CREATE TABLE app.imported_transaction (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  import_batch_id   uuid NOT NULL REFERENCES app.import_batch(id) ON DELETE CASCADE,
  bank_account_id   uuid REFERENCES app.bank_account(id),
  posted_on         date NOT NULL,
  descriptor_raw    text NOT NULL,
  descriptor_clean  text NOT NULL,
  amount_cents      bigint NOT NULL,
  external_id       text,
  -- Hash de deduplicação (§4.6): reimportar o mesmo extrato não duplica.
  dedup_hash        bytea NOT NULL,
  state             text NOT NULL DEFAULT 'orfao' CHECK (state IN (
                      'orfao','conciliado','parcial','divergente','duplicado_suspeito','ignorado')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_imported_dedup UNIQUE (organization_id, dedup_hash)
);
SELECT app.enable_tenant_rls('app.imported_transaction');
CREATE INDEX ix_imported_state ON app.imported_transaction (organization_id, state, posted_on);
CREATE INDEX ix_imported_amount ON app.imported_transaction (organization_id, amount_cents, posted_on);

-- ---------------------------------------------------------------------------
-- Classificação (§6.5). "Confirmação humana PROMOVE a decisão a regra,
-- reduzindo monotonicamente o trabalho a cada ciclo."
-- ---------------------------------------------------------------------------
CREATE TABLE app.classification_rule (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  -- Precedência: menor número decide primeiro. Regra do usuário vence sempre.
  precedence        int  NOT NULL DEFAULT 100,
  matcher           text NOT NULL CHECK (matcher IN ('contains','regex','exact','prefix')),
  pattern           text NOT NULL,
  chart_account_id  uuid NOT NULL REFERENCES app.chart_of_account(id),
  cost_center_id    uuid REFERENCES app.cost_center(id),
  supplier_party_id uuid REFERENCES app.party(id),
  property_id       uuid REFERENCES app.property(id),
  origin            text NOT NULL DEFAULT 'usuario'
                      CHECK (origin IN ('usuario','promovida')),
  hit_count         int  NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_classification_rule UNIQUE (organization_id, matcher, pattern)
);
SELECT app.enable_tenant_rls('app.classification_rule');

-- Memória de classificação: o par descritor/conta usado historicamente (§6.5).
CREATE TABLE app.classification_memory (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  descriptor_clean  text NOT NULL,
  chart_account_id  uuid NOT NULL REFERENCES app.chart_of_account(id),
  cost_center_id    uuid REFERENCES app.cost_center(id),
  supplier_party_id uuid REFERENCES app.party(id),
  occurrences       int  NOT NULL DEFAULT 1,
  last_used_at      timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_classification_memory UNIQUE (organization_id, descriptor_clean, chart_account_id)
);
SELECT app.enable_tenant_rls('app.classification_memory');
CREATE INDEX ix_classification_memory_desc
  ON app.classification_memory USING gin (descriptor_clean gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- Conciliação (§4.6, §6.5). "Toda conciliação automática é reversível e
-- auditada" — o score e os critérios acionados ficam gravados.
-- ---------------------------------------------------------------------------
CREATE TABLE app.reconciliation (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id        uuid NOT NULL REFERENCES app.organization(id),
  imported_transaction_id uuid NOT NULL REFERENCES app.imported_transaction(id) ON DELETE CASCADE,
  receivable_id          uuid REFERENCES app.receivable(id),
  payable_id             uuid REFERENCES app.payable(id),
  settlement_id          uuid REFERENCES app.settlement(id),
  amount_cents           bigint NOT NULL CHECK (amount_cents <> 0),
  state                  text NOT NULL DEFAULT 'conciliado' CHECK (state IN (
                           'conciliado','parcial','divergente','duplicado_suspeito','revertido')),
  method                 text NOT NULL CHECK (method IN ('regra','score','manual')),
  score                  numeric(5,4),
  criteria               jsonb NOT NULL DEFAULT '{}'::jsonb,  -- critérios acionados
  reconciled_by          uuid REFERENCES app.app_user(id),
  reversed_at            timestamptz,
  reversed_by            uuid REFERENCES app.app_user(id),
  reversal_reason        text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT ck_reconciliation_target
    CHECK (num_nonnulls(receivable_id, payable_id) = 1),
  -- Método manual exige responsável nominal (§4.6).
  CONSTRAINT ck_reconciliation_manual
    CHECK (method <> 'manual' OR reconciled_by IS NOT NULL),
  -- Vínculo automático exige score e critérios registrados.
  CONSTRAINT ck_reconciliation_auto
    CHECK (method = 'manual' OR (score IS NOT NULL AND criteria <> '{}'::jsonb))
);
SELECT app.enable_tenant_rls('app.reconciliation');
CREATE INDEX ix_reconciliation_txn ON app.reconciliation (imported_transaction_id)
  WHERE reversed_at IS NULL;

-- Pesos do motor de matching, configuráveis (§6.5) — não constantes de código.
CREATE TABLE app.reconciliation_policy (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid REFERENCES app.organization(id),
  amount_tolerance_cents bigint NOT NULL DEFAULT 0,
  amount_tolerance_pct   numeric(9,6) NOT NULL DEFAULT 0,
  date_window_before_days int NOT NULL DEFAULT 2,
  date_window_after_days  int NOT NULL DEFAULT 5,
  weight_amount     numeric(5,4) NOT NULL DEFAULT 0.50,
  weight_date       numeric(5,4) NOT NULL DEFAULT 0.20,
  weight_descriptor numeric(5,4) NOT NULL DEFAULT 0.20,
  weight_recurrence numeric(5,4) NOT NULL DEFAULT 0.10,
  auto_link_threshold numeric(5,4) NOT NULL DEFAULT 0.90,
  suggest_threshold   numeric(5,4) NOT NULL DEFAULT 0.55,
  valid_range       daterange NOT NULL DEFAULT daterange(CURRENT_DATE, NULL, '[)'),
  created_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app.reconciliation_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.reconciliation_policy FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.reconciliation_policy
  USING (organization_id IS NULL OR organization_id = app.current_organization())
  WITH CHECK (organization_id = app.current_organization());
-- Catálogo com linhas GLOBAIS (organization_id NULL) semeadas por migration.
-- `NO FORCE` permite ao DONO (app_migrator) semeá-las; `app_rw` permanece
-- integralmente sob a política — não pode ler nem escrever linha de outra
-- organização, nem criar linha global.
ALTER TABLE app.reconciliation_policy NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.reconciliation_policy (organization_id) VALUES (NULL);

-- Régua de cobrança (§6.6), configurável por segmento e perfil de risco.
CREATE TABLE app.dunning_rule (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  segment           text NOT NULL DEFAULT 'padrao',
  step_order        int  NOT NULL,
  offset_days       int  NOT NULL,       -- negativo = pré-vencimento
  channel           text NOT NULL CHECK (channel IN ('email','whatsapp','sms','carta','cartorio')),
  template_key      text NOT NULL,
  requires_authorization boolean NOT NULL DEFAULT false,
  action            text NOT NULL DEFAULT 'notificar' CHECK (action IN (
                      'notificar','notificacao_extrajudicial','protesto','acao_despejo')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_dunning_step UNIQUE (organization_id, segment, step_order)
);
SELECT app.enable_tenant_rls('app.dunning_rule');

CREATE TABLE app.dunning_event (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  receivable_id     uuid NOT NULL REFERENCES app.receivable(id) ON DELETE CASCADE,
  dunning_rule_id   uuid REFERENCES app.dunning_rule(id),
  step_order        int  NOT NULL,
  state             text NOT NULL DEFAULT 'agendado'
                      CHECK (state IN ('agendado','enviado','falhou','cancelado','autorizado')),
  scheduled_for     date NOT NULL,
  sent_at           timestamptz,
  -- Evidência de entrega (§6.6, §11).
  delivery_evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  authorized_by     uuid REFERENCES app.app_user(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  CONSTRAINT uq_dunning_event UNIQUE (receivable_id, step_order)
);
SELECT app.enable_tenant_rls('app.dunning_event');

-- Acordo de parcelamento (§6.6).
CREATE TABLE app.settlement_agreement (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id),
  original_total_cents bigint NOT NULL CHECK (original_total_cents > 0),
  agreed_total_cents   bigint NOT NULL CHECK (agreed_total_cents > 0),
  installments      int  NOT NULL CHECK (installments > 0),
  amortized_cents   bigint NOT NULL DEFAULT 0,
  state             text NOT NULL DEFAULT 'vigente'
                      CHECK (state IN ('vigente','cumprido','descumprido','cancelado')),
  calculation_id    uuid,
  calculation_computed_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at)
);
SELECT app.enable_tenant_rls('app.settlement_agreement');

CREATE TABLE app.settlement_agreement_item (
  agreement_id   uuid NOT NULL REFERENCES app.settlement_agreement(id) ON DELETE CASCADE,
  receivable_id  uuid NOT NULL REFERENCES app.receivable(id),
  organization_id uuid NOT NULL REFERENCES app.organization(id),
  role           text NOT NULL CHECK (role IN ('origem','parcela')),
  PRIMARY KEY (agreement_id, receivable_id, role)
);
SELECT app.enable_tenant_rls('app.settlement_agreement_item');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.payable','app.credit_card','app.card_invoice','app.card_transaction',
    'app.import_batch','app.imported_transaction','app.classification_rule',
    'app.reconciliation','app.dunning_rule','app.dunning_event','app.settlement_agreement'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.payable','app.reconciliation'));
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'app.payable','app.credit_card','app.card_invoice','app.card_transaction',
    'app.imported_transaction','app.classification_rule','app.reconciliation',
    'app.dunning_event','app.settlement_agreement'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
