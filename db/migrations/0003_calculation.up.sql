-- 0003 · Calculation: derivação recuperável universal (V-01).
-- Referências: CLAUDE.md §1.7, §5.1, §8.2 · ADR-0002.
-- Esta é a tabela que sustenta a tese do produto. Toda entidade que carrega
-- número derivado referencia uma linha daqui.

-- Catálogo de fórmulas. Espelha packages/core/src/formulas e serve de âncora de
-- FK: nenhuma Calculation pode citar fórmula não registrada.
CREATE TABLE app.formula (
  formula_key      text NOT NULL,
  formula_version  text NOT NULL,               -- semver
  title            text NOT NULL,
  description      text NOT NULL,
  doc_path         text NOT NULL,               -- docs/formulas/<key>.md (§5.1)
  legal_basis      text,                        -- referência normativa quando houver
  output_unit      text NOT NULL CHECK (output_unit IN ('BRL','factor','percent','ratio','days')),
  rounding         text NOT NULL CHECK (rounding IN ('half_up','half_even','half_down','floor','ceil','none')),
  scale            int  NOT NULL,               -- casas decimais do resultado
  deprecated_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (formula_key, formula_version)
);

-- Particionada por mês desde a primeira migration (L-06 da sessão zero): no
-- volume alvo da §9 são ~2,2M linhas/ano; repartir depois exigiria janela de
-- manutenção sobre a tabela mais crítica do sistema.
CREATE TABLE app.calculation (
  id                uuid        NOT NULL DEFAULT gen_random_uuid(),
  computed_at       timestamptz NOT NULL DEFAULT now(),
  organization_id   uuid        NOT NULL REFERENCES app.organization(id),
  formula_key       text        NOT NULL,
  formula_version   text        NOT NULL,
  engine_version    text        NOT NULL,

  -- Entradas tipadas, com referência à entidade e ao campo de origem (§5.1).
  inputs            jsonb       NOT NULL,

  -- Saída: valor, unidade, precisão e política de arredondamento (§5.1).
  output_value      numeric(24,8) NOT NULL,
  output_unit       text        NOT NULL,
  output_scale      int         NOT NULL,
  output_rounding   text        NOT NULL,
  -- Representação canônica em centavos quando a unidade é monetária (ADR-0004).
  output_cents      bigint,

  computed_by       uuid,
  actor_kind        text NOT NULL DEFAULT 'system'
                      CHECK (actor_kind IN ('user','system','agent','migration')),

  -- Recálculo legítimo encadeia; o valor anterior permanece consultável (§5.1).
  supersedes_id     uuid,
  supersedes_at     timestamptz,
  supersede_reason  text,

  -- Contexto de negócio para a navegação da fita (§8.2).
  subject_type      text,        -- 'contract' | 'receivable' | 'payout_line' | ...
  subject_id        uuid,
  competence        date,        -- competência de referência, quando aplicável

  CONSTRAINT pk_calculation PRIMARY KEY (id, computed_at),
  CONSTRAINT fk_calculation_formula
    FOREIGN KEY (formula_key, formula_version) REFERENCES app.formula(formula_key, formula_version),
  CONSTRAINT ck_calculation_money_cents
    CHECK (output_unit <> 'BRL' OR output_cents IS NOT NULL),
  CONSTRAINT ck_calculation_supersede
    CHECK ((supersedes_id IS NULL) = (supersedes_at IS NULL))
) PARTITION BY RANGE (computed_at);

SELECT app.enable_tenant_rls('app.calculation');
CREATE TABLE app.calculation_default PARTITION OF app.calculation DEFAULT;
SELECT app.ensure_partitions_ahead('app.calculation'::regclass, 12);

CREATE INDEX ix_calculation_subject ON app.calculation (organization_id, subject_type, subject_id, computed_at DESC);
CREATE INDEX ix_calculation_formula ON app.calculation (organization_id, formula_key, computed_at DESC);
CREATE INDEX ix_calculation_supersedes ON app.calculation (supersedes_id) WHERE supersedes_id IS NOT NULL;

-- Chave de idempotência global (ADR-0002, item 6). Não pode viver na tabela
-- particionada porque um índice único ali teria de incluir computed_at, que é
-- exatamente o que muda entre duas execuções do mesmo cálculo.
CREATE TABLE app.calculation_key (
  organization_id       uuid NOT NULL REFERENCES app.organization(id),
  idempotency_key       text NOT NULL,
  calculation_id        uuid NOT NULL,
  calculation_computed_at timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, idempotency_key),
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at) ON DELETE CASCADE
);
SELECT app.enable_tenant_rls('app.calculation_key');

-- Passos intermediários nomeados e ordenados (§5.1, §8.2).
-- `exact_value` guarda a plena precisão; `display_value` o que a fita exibe.
-- L-02 da sessão zero: não há arredondamento intermediário.
CREATE TABLE app.calculation_step (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid NOT NULL REFERENCES app.organization(id),
  calculation_id          uuid NOT NULL,
  calculation_computed_at timestamptz NOT NULL,
  ordinal                 int  NOT NULL,
  step_key                text NOT NULL,
  label                   text NOT NULL,
  exact_value             numeric(38,18),
  display_value           text NOT NULL,
  unit                    text NOT NULL,
  detail                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at) ON DELETE CASCADE,
  CONSTRAINT uq_calculation_step UNIQUE (calculation_id, calculation_computed_at, ordinal)
);
SELECT app.enable_tenant_rls('app.calculation_step');

-- Referências navegáveis até o documento fonte (§5.1, §8.2). É este vínculo que
-- torna cada linha da fita clicável até a publicação de índice, a cláusula do
-- aditivo ou a página do documento.
CREATE TABLE app.calculation_reference (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid NOT NULL REFERENCES app.organization(id),
  calculation_id          uuid NOT NULL,
  calculation_computed_at timestamptz NOT NULL,
  ref_type                text NOT NULL CHECK (ref_type IN (
                            'index_publication','contract','contract_amendment','document',
                            'receivable','charge_item','field_value','valuation','calculation',
                            'configuration_set','property_unit')),
  ref_id                  uuid NOT NULL,
  role                    text NOT NULL,        -- papel da referência no cálculo
  detail                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  FOREIGN KEY (calculation_id, calculation_computed_at)
    REFERENCES app.calculation(id, computed_at) ON DELETE CASCADE
);
SELECT app.enable_tenant_rls('app.calculation_reference');
CREATE INDEX ix_calculation_reference_target ON app.calculation_reference (organization_id, ref_type, ref_id);
CREATE INDEX ix_calculation_reference_calc   ON app.calculation_reference (calculation_id, calculation_computed_at);

-- Imutabilidade (§5.1, ADR-0002 item 4). Recálculo cria linha nova com
-- supersedes; jamais UPDATE, jamais DELETE.
CREATE FUNCTION app.reject_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION
    'operacao % proibida em %: objeto imutavel (CLAUDE.md §5.1). Use supersedes.',
    TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER trg_calculation_immutable
  BEFORE UPDATE OR DELETE ON app.calculation
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();

CREATE TRIGGER trg_calculation_step_immutable
  BEFORE UPDATE OR DELETE ON app.calculation_step
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();

SELECT app.attach_audit('app.calculation'::regclass, false);

GRANT SELECT, INSERT ON app.formula, app.calculation, app.calculation_key,
                        app.calculation_step, app.calculation_reference TO app_rw;
REVOKE UPDATE, DELETE ON app.calculation, app.calculation_step FROM app_rw;
