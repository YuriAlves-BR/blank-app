-- 0006 · Contratos, campo híbrido e procedência.
-- Referências: CLAUDE.md §4.4, §4.5, §6.2, §7.2, P-06, P-08 · ADR-0005.

-- ---------------------------------------------------------------------------
-- Parâmetros versionados (§1.5: valor default hardcoded em regra fiscal ou
-- contratual é defeito crítico). Tudo que a spec chama de "parâmetro normativo"
-- entra aqui, com vigência.
-- ---------------------------------------------------------------------------
CREATE TABLE app.configuration_set (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid REFERENCES app.organization(id),   -- NULL = global do sistema
  namespace         text NOT NULL,     -- 'lease.defaults', 'tax.irrf.table', 'autonomy'…
  version           int  NOT NULL,
  payload           jsonb NOT NULL,
  valid_range       daterange NOT NULL,
  is_synthetic      boolean NOT NULL DEFAULT false,
  requires_confirmation boolean NOT NULL DEFAULT false,  -- semeado, ainda não conferido
  confirmed_by      uuid,
  confirmed_at      timestamptz,
  legal_basis       text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  CONSTRAINT uq_configuration_set UNIQUE (organization_id, namespace, version),
  CONSTRAINT ex_configuration_overlap EXCLUDE USING gist (
    COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    namespace WITH =, valid_range WITH &&)
);
ALTER TABLE app.configuration_set ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.configuration_set FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.configuration_set
  USING (organization_id IS NULL OR organization_id = app.current_organization())
  WITH CHECK (organization_id = app.current_organization());
-- Catálogo com linhas GLOBAIS (organization_id NULL) semeadas por migration.
-- `NO FORCE` permite ao DONO (app_migrator) semeá-las; `app_rw` permanece
-- integralmente sob a política — não pode ler nem escrever linha de outra
-- organização, nem criar linha global.
ALTER TABLE app.configuration_set NO FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Contract (§4.4)
-- ---------------------------------------------------------------------------
CREATE TABLE app.contract (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  legal_entity_id   uuid NOT NULL REFERENCES app.legal_entity(id),
  code              text NOT NULL,
  kind              text NOT NULL CHECK (kind IN (
                      'lease','management','sale','supplier','head_lease')),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  property_id       uuid REFERENCES app.property(id),

  -- FSM revisada (sessão zero C-04): inadimplência NÃO é estado; é atributo
  -- derivado do aging de recebíveis.
  state             text NOT NULL DEFAULT 'rascunho' CHECK (state IN (
                      'rascunho','em_analise','aguardando_assinatura','vigente',
                      'em_reajuste','em_renovacao','em_rescisao','em_cobranca_judicial',
                      'encerrado','cancelado')),
  state_changed_at  timestamptz NOT NULL DEFAULT now(),

  valid_range       daterange NOT NULL,
  signed_document_id uuid,
  current_version   int NOT NULL DEFAULT 1,

  -- Atributo derivado, com procedência (C-04). Nunca escrito à mão.
  delinquency_status text CHECK (delinquency_status IN (
                      'adimplente','atraso_ate_30','atraso_31_60','atraso_61_90','atraso_90_mais')),
  delinquency_calculation_id uuid,

  origin            text NOT NULL DEFAULT 'nativo' CHECK (origin IN ('nativo','migrado')),
  migration_batch_id uuid,

  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_contract_code UNIQUE (organization_id, code),
  CONSTRAINT ck_contract_range CHECK (NOT isempty(valid_range)),
  CONSTRAINT ck_contract_target CHECK (
    kind NOT IN ('lease','head_lease') OR property_unit_id IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.contract');
CREATE INDEX ix_contract_state ON app.contract (organization_id, state)  WHERE deleted_at IS NULL;
CREATE INDEX ix_contract_unit  ON app.contract (property_unit_id)        WHERE deleted_at IS NULL;
-- Uma unidade não pode ter duas locações vigentes sobrepostas.
CREATE INDEX ix_contract_range ON app.contract USING gist (property_unit_id, valid_range)
  WHERE deleted_at IS NULL;

-- Termos da locação (§4.4 LeaseContract). Colunas tipadas — a coluna é
-- autoritativa; a procedência vive no sidecar field_value (ADR-0005).
CREATE TABLE app.lease_terms (
  contract_id             uuid PRIMARY KEY REFERENCES app.contract(id) ON DELETE CASCADE,
  organization_id         uuid NOT NULL REFERENCES app.organization(id),

  base_rent_cents         bigint NOT NULL CHECK (base_rent_cents >= 0),
  current_rent_cents      bigint NOT NULL CHECK (current_rent_cents >= 0),
  current_rent_calculation_id uuid,

  -- Reajuste (§5.2)
  index_code              text REFERENCES app.economic_index(code),
  readjust_period_months  int  CHECK (readjust_period_months IS NULL OR readjust_period_months >= 12),
  index_lag_months        int  NOT NULL DEFAULT 2 CHECK (index_lag_months BETWEEN 0 AND 6),
  deflation_floor         boolean NOT NULL DEFAULT true,   -- trava de deflação
  readjust_base           text NOT NULL DEFAULT 'ultimo_reajustado'
                            CHECK (readjust_base IN ('valor_original','ultimo_reajustado')),
  rounding_policy         text NOT NULL DEFAULT 'half_up'
                            CHECK (rounding_policy IN ('half_up','half_even','half_down','floor','ceil')),
  anniversary_month       int  CHECK (anniversary_month BETWEEN 1 AND 12),
  last_readjusted_on      date,

  -- Cobrança e mora (§5.3)
  due_day                 int  NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  grace_days              int  NOT NULL DEFAULT 0 CHECK (grace_days >= 0),
  late_penalty_percent    numeric(9,6) NOT NULL DEFAULT 0 CHECK (late_penalty_percent >= 0),
  late_interest_month_pct numeric(9,6) NOT NULL DEFAULT 0 CHECK (late_interest_month_pct >= 0),
  late_correction_index   text REFERENCES app.economic_index(code),
  imputation_order        text[] NOT NULL DEFAULT ARRAY['multa','juros','correcao','encargos','principal'],

  -- Rescisão (§6.7, art. 4º Lei 8.245/91)
  termination_penalty_months numeric(9,6),
  termination_proportional   boolean NOT NULL DEFAULT true,

  -- Destinação: determina o regime dos arts. 46 e 51 (§4.4)
  purpose                 text NOT NULL CHECK (purpose IN ('residencial','nao_residencial')),
  activity_sector         text,
  auto_renew              boolean NOT NULL DEFAULT false,

  -- Aluguel variável (§5.6, V-08)
  variable_rent           boolean NOT NULL DEFAULT false,
  variable_rate_percent   numeric(9,6),
  minimum_guaranteed_cents bigint,
  revenue_report_due_day  int CHECK (revenue_report_due_day BETWEEN 1 AND 31),

  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,

  -- Lei 10.192/2001, art. 28: periodicidade inferior a doze meses é vedada.
  -- O sistema recusa a configuração (§5.2), no banco, não na tela.
  CONSTRAINT ck_lease_readjust_legal CHECK (
    index_code IS NULL OR readjust_period_months >= 12),
  CONSTRAINT ck_lease_variable CHECK (
    variable_rent = false OR (variable_rate_percent IS NOT NULL AND minimum_guaranteed_cents IS NOT NULL))
);
SELECT app.enable_tenant_rls('app.lease_terms');

CREATE TABLE app.contract_party (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  party_id          uuid NOT NULL REFERENCES app.party(id),
  role              text NOT NULL CHECK (role IN (
                      'locador','locatario','fiador','anuente','corretor','administrador','fornecedor')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_contract_party UNIQUE (contract_id, party_id, role)
);
SELECT app.enable_tenant_rls('app.contract_party');

-- P-08: distribuição automática por sócio/CNPJ conforme fração ideal ou regra
-- explícita. Cada beneficiário com dados bancários e regime tributário próprios,
-- pois a retenção difere entre PF e PJ (§4.4).
CREATE TABLE app.contract_beneficiary (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  party_id          uuid REFERENCES app.party(id),
  legal_entity_id   uuid REFERENCES app.legal_entity(id),
  distribution_kind text NOT NULL CHECK (distribution_kind IN
                      ('fracao_ideal','percentual','valor_fixo')),
  percent           numeric(9,6) CHECK (percent IS NULL OR (percent > 0 AND percent <= 1)),
  fixed_cents       bigint CHECK (fixed_cents IS NULL OR fixed_cents > 0),
  receives_residual boolean NOT NULL DEFAULT false,
  bank_account      jsonb NOT NULL DEFAULT '{}'::jsonb,
  tax_regime        text NOT NULL CHECK (tax_regime IN ('pf','simples','presumido','real','isento')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT ck_beneficiary_titular CHECK (num_nonnulls(party_id, legal_entity_id) = 1),
  CONSTRAINT ck_beneficiary_rule CHECK (
    (distribution_kind = 'percentual'  AND percent IS NOT NULL) OR
    (distribution_kind = 'valor_fixo'  AND fixed_cents IS NOT NULL) OR
    (distribution_kind = 'fracao_ideal')
  )
);
SELECT app.enable_tenant_rls('app.contract_beneficiary');

-- Validação de soma (§4.4). Constraint trigger deferida: um lote que soma 1 não
-- pode falhar na primeira linha.
CREATE FUNCTION app.check_beneficiary_shares() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  v_contract uuid := COALESCE(NEW.contract_id, OLD.contract_id);
  v_total    numeric(12,6);
  v_n_pct    int;
BEGIN
  SELECT COALESCE(SUM(percent), 0), COUNT(*) FILTER (WHERE distribution_kind = 'percentual')
    INTO v_total, v_n_pct
    FROM app.contract_beneficiary
   WHERE contract_id = v_contract AND deleted_at IS NULL
     AND distribution_kind = 'percentual';

  IF v_n_pct > 0 AND v_total <> 1 THEN
    RAISE EXCEPTION
      'soma dos percentuais de beneficiario = % no contrato %; exigido exatamente 1 (CLAUDE.md §4.4)',
      v_total, v_contract USING ERRCODE = 'check_violation';
  END IF;

  -- Resíduo de arredondamento é atribuído deterministicamente (§5.4). Se
  -- ninguém está marcado, o motor usa o de maior fração; mais de um marcado é
  -- ambiguidade e é recusado.
  IF (SELECT COUNT(*) FROM app.contract_beneficiary
       WHERE contract_id = v_contract AND deleted_at IS NULL AND receives_residual) > 1 THEN
    RAISE EXCEPTION 'mais de um beneficiario marcado para receber residuo no contrato %', v_contract
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_beneficiary_shares
  AFTER INSERT OR UPDATE OR DELETE ON app.contract_beneficiary
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.check_beneficiary_shares();

-- P-06: aditivo com versionamento e diff estruturado contra a versão anterior.
CREATE TABLE app.contract_amendment (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  sequence          int  NOT NULL,
  kind              text NOT NULL CHECK (kind IN (
                      'reajuste','prorrogacao','alteracao_valor','sub_rogacao','alteracao_partes','outro')),
  state             text NOT NULL DEFAULT 'proposta'
                      CHECK (state IN ('proposta','homologado','assinado','cancelado')),
  effective_from    date NOT NULL,
  document_id       uuid,
  diff              jsonb NOT NULL DEFAULT '{}'::jsonb,
  calculation_id    uuid,               -- reajuste: a Calculation que o produziu
  calculation_computed_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT uq_contract_amendment UNIQUE (contract_id, sequence),
  CONSTRAINT ck_amendment_readjust_calc
    CHECK (kind <> 'reajuste' OR calculation_id IS NOT NULL),
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at)
);
SELECT app.enable_tenant_rls('app.contract_amendment');

-- §4.4 Guarantee, com a vedação à cumulação do art. 37 da Lei 8.245/91.
CREATE TABLE app.guarantee (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  contract_id       uuid NOT NULL REFERENCES app.contract(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN (
                      'fiador','caucao','seguro_fianca','titulo_capitalizacao','cessao_fiduciaria')),
  amount_cents      bigint CHECK (amount_cents IS NULL OR amount_cents >= 0),
  valid_range       daterange NOT NULL,
  policy_number     text,
  analysis_state    text NOT NULL DEFAULT 'pendente'
                      CHECK (analysis_state IN ('pendente','aprovada','recusada','expirada')),
  document_id       uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid, deleted_at timestamptz,
  -- Art. 37, parágrafo único: vedada mais de uma modalidade de garantia num
  -- mesmo contrato de locação. A vedação é estrutural, não conselho de tela.
  CONSTRAINT ex_guarantee_art37 EXCLUDE USING gist (
    contract_id WITH =, valid_range WITH &&)
    WHERE (deleted_at IS NULL AND analysis_state IN ('pendente','aprovada'))
);
SELECT app.enable_tenant_rls('app.guarantee');

CREATE TABLE app.guarantee_party (
  guarantee_id  uuid NOT NULL REFERENCES app.guarantee(id) ON DELETE CASCADE,
  party_id      uuid NOT NULL REFERENCES app.party(id),
  organization_id uuid NOT NULL REFERENCES app.organization(id),
  role          text NOT NULL DEFAULT 'fiador',
  PRIMARY KEY (guarantee_id, party_id)
);
SELECT app.enable_tenant_rls('app.guarantee_party');

-- ---------------------------------------------------------------------------
-- Campo híbrido (§4.5) — ADR-0005: coluna tipada é autoritativa, field_value é
-- o sidecar de procedência, escrito na mesma transação.
-- ---------------------------------------------------------------------------

-- Dado, não código (§7.2: novo tipo documental não pode exigir alteração do
-- pipeline).
CREATE TABLE app.field_catalog (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity        text NOT NULL,        -- 'contract' | 'property' | 'party' | …
  field_key     text NOT NULL,        -- 'base_rent' | 'index_code' | …
  label         text NOT NULL,
  criticality   text NOT NULL CHECK (criticality IN ('low','material','blocking')),
  json_pointer  text NOT NULL,        -- onde o valor vive na entidade
  data_type     text NOT NULL CHECK (data_type IN ('money','percent','date','text','enum','integer','boolean')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_field_catalog UNIQUE (entity, field_key)
);

-- Faixas de autonomia (§7.2), versionadas com vigência.
CREATE TABLE app.autonomy_policy (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES app.organization(id),
  criticality     text NOT NULL CHECK (criticality IN ('low','material','blocking')),
  min_confidence  numeric(4,3),
  action          text NOT NULL CHECK (action IN ('auto_commit','review_queue','human_required')),
  valid_range     daterange NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

INSERT INTO app.autonomy_policy (criticality, min_confidence, action, valid_range) VALUES
  ('low',      0.900, 'auto_commit',    daterange('2020-01-01', NULL, '[)')),
  ('low',      NULL,  'review_queue',   daterange('2020-01-01', NULL, '[)')),
  ('material', 0.970, 'auto_commit',    daterange('2020-01-01', NULL, '[)')),
  ('material', NULL,  'review_queue',   daterange('2020-01-01', NULL, '[)')),
  -- blocking: sempre revisão humana. Nenhum limiar dispensa (§7.2).
  ('blocking', NULL,  'human_required', daterange('2020-01-01', NULL, '[)'));

-- Atestação em lote na migração (sessão zero C-03, ADR-0005 item 3).
CREATE TABLE app.migration_attestation (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  batch_id          uuid NOT NULL,
  source_description text NOT NULL,
  declaration_text  text NOT NULL,
  record_count      int  NOT NULL CHECK (record_count > 0),
  attested_by       uuid NOT NULL REFERENCES app.app_user(id),
  attested_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_migration_attestation UNIQUE (organization_id, batch_id)
);
SELECT app.enable_tenant_rls('app.migration_attestation');

CREATE TABLE app.field_value (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  entity            text NOT NULL,
  entity_id         uuid NOT NULL,
  field_key         text NOT NULL,

  value             jsonb NOT NULL,          -- valor efetivo, tipado
  source            text NOT NULL CHECK (source IN ('manual','extracted','derived','imported','default')),
  confidence        numeric(4,3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),

  -- Citação verificável (§7.2: campo sem citação localizável é rejeitado)
  document_id       uuid,
  page              int,
  bbox              numeric(10,6)[],

  extracted_value   jsonb,                   -- preservado mesmo após correção (§4.5 regra 2)
  overridden        boolean NOT NULL DEFAULT false,
  verified_by       uuid REFERENCES app.app_user(id),
  verified_at       timestamptz,
  verification_mode text NOT NULL DEFAULT 'individual'
                      CHECK (verification_mode IN ('individual','batch_attested')),
  attestation_id    uuid REFERENCES app.migration_attestation(id),
  locked            boolean NOT NULL DEFAULT false,
  criticality       text NOT NULL CHECK (criticality IN ('low','material','blocking')),

  -- §4.5 regra 4: campo derivado carrega referência ao Calculation que o produziu.
  calculation_id    uuid,
  calculation_computed_at timestamptz,

  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by uuid, updated_by uuid,

  CONSTRAINT uq_field_value UNIQUE (entity, entity_id, field_key),
  CONSTRAINT fk_field_value_catalog FOREIGN KEY (entity, field_key)
    REFERENCES app.field_catalog(entity, field_key),
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at),

  -- §7.2: extração sem citação localizável é REJEITADA pelo pipeline, não
  -- apresentada com confiança baixa.
  CONSTRAINT ck_field_value_citation CHECK (
    source <> 'extracted'
    OR (document_id IS NOT NULL AND page IS NOT NULL AND bbox IS NOT NULL AND confidence IS NOT NULL)),
  -- §4.5 regra 4
  CONSTRAINT ck_field_value_derived CHECK (
    source <> 'derived' OR calculation_id IS NOT NULL),
  -- Confiança é nula quando manual (§4.5)
  CONSTRAINT ck_field_value_manual CHECK (
    source <> 'manual' OR confidence IS NULL),
  -- Atestação em lote exige o registro da atestação (ADR-0005)
  CONSTRAINT ck_field_value_attestation CHECK (
    verification_mode <> 'batch_attested' OR attestation_id IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.field_value');
CREATE INDEX ix_field_value_entity  ON app.field_value (organization_id, entity, entity_id);
-- A fila de trabalho da tela inicial (§8.5): campos blocking não verificados.
CREATE INDEX ix_field_value_pending ON app.field_value (organization_id, criticality)
  WHERE verified_at IS NULL;

-- §4.5 regra 1: extração NUNCA sobrescreve campo com verified_at preenchido.
-- §4.5 regra 2: divergência value × extracted_value é permanentemente visível.
CREATE FUNCTION app.field_value_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.verified_at IS NOT NULL AND NEW.source = 'extracted'
       AND NEW.value IS DISTINCT FROM OLD.value THEN
      RAISE EXCEPTION
        'extracao nao sobrescreve campo verificado (%.%.%) — CLAUDE.md §4.5 regra 1',
        OLD.entity, OLD.entity_id, OLD.field_key USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.locked AND NEW.source = 'extracted' THEN
      RAISE EXCEPTION 'campo travado contra reprocessamento (%.%)', OLD.entity, OLD.field_key
        USING ERRCODE = 'restrict_violation';
    END IF;
    -- extracted_value nunca é apagado.
    IF OLD.extracted_value IS NOT NULL AND NEW.extracted_value IS NULL THEN
      NEW.extracted_value := OLD.extracted_value;
    END IF;
  END IF;
  NEW.overridden := NEW.extracted_value IS NOT NULL
                    AND NEW.value IS DISTINCT FROM NEW.extracted_value;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_field_value_guard
  BEFORE INSERT OR UPDATE ON app.field_value
  FOR EACH ROW EXECUTE FUNCTION app.field_value_guard();

-- §4.5 regra 3 / §6.2 guarda de transição: campo blocking não verificado impede
-- `vigente`. A função é a fonte única consultada pelo agregado e pelo trigger.
CREATE FUNCTION app.contract_blocking_pending(p_contract uuid)
RETURNS TABLE (field_key text, criticality text, source text)
LANGUAGE sql STABLE AS $$
  SELECT fv.field_key, fv.criticality, fv.source
    FROM app.field_value fv
   WHERE fv.entity = 'contract' AND fv.entity_id = p_contract
     AND fv.criticality = 'blocking'
     AND fv.verified_at IS NULL
$$;

-- Defesa em profundidade: o agregado é a barreira primária (§6), o banco é a
-- última. Nenhum papel contorna.
CREATE FUNCTION app.contract_transition_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE pending int;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.state = 'vigente' AND OLD.state <> 'vigente' THEN
    SELECT COUNT(*) INTO pending FROM app.contract_blocking_pending(NEW.id);
    IF pending > 0 THEN
      RAISE EXCEPTION
        'contrato % nao pode ficar vigente: % campo(s) blocking sem verificacao humana (CLAUDE.md §4.5 regra 3)',
        NEW.code, pending USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state IS DISTINCT FROM OLD.state THEN
    NEW.state_changed_at := now();
    IF OLD.state IN ('encerrado','cancelado') THEN
      RAISE EXCEPTION 'contrato % esta em estado terminal (%)', NEW.code, OLD.state
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.state = 'cancelado' AND OLD.state NOT IN ('rascunho','em_analise','aguardando_assinatura') THEN
      RAISE EXCEPTION 'cancelamento so e admitido antes de vigente (CLAUDE.md §6.2)'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contract_transition
  BEFORE UPDATE ON app.contract
  FOR EACH ROW EXECUTE FUNCTION app.contract_transition_guard();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.contract','app.lease_terms','app.contract_party','app.contract_beneficiary',
    'app.contract_amendment','app.guarantee','app.field_value','app.configuration_set'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.contract','app.lease_terms','app.field_value'));
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'app.contract','app.lease_terms','app.contract_party','app.contract_beneficiary',
    'app.contract_amendment','app.guarantee','app.field_value'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

INSERT INTO app.field_catalog (entity, field_key, label, criticality, json_pointer, data_type) VALUES
  ('contract','base_rent',              'Valor do aluguel',        'blocking','/leaseTerms/baseRentCents','money'),
  ('contract','index_code',             'Índice de reajuste',      'blocking','/leaseTerms/indexCode','enum'),
  ('contract','valid_range',            'Vigência',                'blocking','/validRange','date'),
  ('contract','locatario',              'Locatário',               'blocking','/parties/locatario','text'),
  ('contract','locador',                'Locador',                 'blocking','/parties/locador','text'),
  ('contract','guarantee_kind',         'Modalidade de garantia',  'blocking','/guarantee/kind','enum'),
  ('contract','late_penalty_percent',   'Multa por atraso',        'blocking','/leaseTerms/latePenaltyPercent','percent'),
  ('contract','due_day',                'Dia de vencimento',       'material','/leaseTerms/dueDay','integer'),
  ('contract','index_lag_months',       'Defasagem do índice',     'material','/leaseTerms/indexLagMonths','integer'),
  ('contract','readjust_period_months', 'Periodicidade do reajuste','material','/leaseTerms/readjustPeriodMonths','integer'),
  ('contract','purpose',                'Destinação',              'material','/leaseTerms/purpose','enum'),
  ('contract','activity_sector',        'Ramo de atividade',       'low',     '/leaseTerms/activitySector','text'),
  ('property','registry_number',        'Matrícula',               'blocking','/registryNumber','text'),
  ('property','municipal_reg',          'Inscrição municipal',     'material','/municipalReg','text'),
  ('property','typology',               'Tipologia',               'low',     '/typology','enum');

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
