-- 0004 · Pessoas e ativos.
-- Referências: CLAUDE.md §4.2, §4.3, P-01..P-04, P-15 · sessão zero C-05.

-- ---------------------------------------------------------------------------
-- Validação de documento por dígito verificador (§4.2). No banco, porque é
-- invariante de dado, não regra de tela.
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.is_valid_cpf(doc text) RETURNS boolean
  LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d int[]; s int; i int; dv1 int; dv2 int;
BEGIN
  IF doc IS NULL OR doc !~ '^[0-9]{11}$' THEN RETURN false; END IF;
  IF doc ~ '^(.)\1{10}$' THEN RETURN false; END IF;      -- 000…, 111…, etc.
  d := string_to_array(doc, NULL)::int[];
  s := 0; FOR i IN 1..9 LOOP s := s + d[i] * (11 - i); END LOOP;
  dv1 := 11 - (s % 11); IF dv1 >= 10 THEN dv1 := 0; END IF;
  s := 0; FOR i IN 1..10 LOOP s := s + d[i] * (12 - i); END LOOP;
  dv2 := 11 - (s % 11); IF dv2 >= 10 THEN dv2 := 0; END IF;
  RETURN d[10] = dv1 AND d[11] = dv2;
END;
$$;

CREATE FUNCTION app.is_valid_cnpj(doc text) RETURNS boolean
  LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d int[]; w1 int[] := ARRAY[5,4,3,2,9,8,7,6,5,4,3,2];
        w2 int[] := ARRAY[6,5,4,3,2,9,8,7,6,5,4,3,2];
        s int; i int; dv1 int; dv2 int;
BEGIN
  IF doc IS NULL OR doc !~ '^[0-9]{14}$' THEN RETURN false; END IF;
  IF doc ~ '^(.)\1{13}$' THEN RETURN false; END IF;
  d := string_to_array(doc, NULL)::int[];
  s := 0; FOR i IN 1..12 LOOP s := s + d[i] * w1[i]; END LOOP;
  dv1 := s % 11; dv1 := CASE WHEN dv1 < 2 THEN 0 ELSE 11 - dv1 END;
  s := 0; FOR i IN 1..13 LOOP s := s + d[i] * w2[i]; END LOOP;
  dv2 := s % 11; dv2 := CASE WHEN dv2 < 2 THEN 0 ELSE 11 - dv2 END;
  RETURN d[13] = dv1 AND d[14] = dv2;
END;
$$;

-- ---------------------------------------------------------------------------
-- Party (§4.2, P-01): a mesma pessoa é locatária em um contrato e fiadora em
-- outro, sem duplicação. Papéis acumulam-se em party_role.
-- ---------------------------------------------------------------------------
CREATE TABLE app.party (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  kind              text NOT NULL CHECK (kind IN ('pf','pj')),
  tax_id            text NOT NULL,
  legal_name        text NOT NULL,
  trade_name        text,
  -- Qualificação (§4.2). PF: estado civil, regime de bens, profissão…
  -- PJ: natureza jurídica, sócios, representantes com poderes e vigência.
  qualification     jsonb NOT NULL DEFAULT '{}'::jsonb,
  address           jsonb NOT NULL DEFAULT '{}'::jsonb,
  contacts          jsonb NOT NULL DEFAULT '[]'::jsonb,
  bank_accounts     jsonb NOT NULL DEFAULT '[]'::jsonb,
  tax_regime        text CHECK (tax_regime IN ('pf','simples','presumido','real','isento')),
  -- LGPD (sessão zero C-08): eliminação é pseudonimização; o hash salgado do
  -- documento é retido para deduplicação, o documento em claro não.
  pseudonymized_at  timestamptz,
  tax_id_hash       bytea,
  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  CONSTRAINT ck_party_document CHECK (
    pseudonymized_at IS NOT NULL
    OR (kind = 'pf' AND app.is_valid_cpf(tax_id))
    OR (kind = 'pj' AND app.is_valid_cnpj(tax_id))
  ),
  CONSTRAINT uq_party_tax UNIQUE (organization_id, tax_id)
);
SELECT app.enable_tenant_rls('app.party');
CREATE INDEX ix_party_name ON app.party USING gin (to_tsvector('portuguese', legal_name));

CREATE TABLE app.party_role (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  party_id          uuid NOT NULL REFERENCES app.party(id),
  role              text NOT NULL CHECK (role IN (
                      'locador','locatario','fiador','anuente','corretor',
                      'fornecedor','socio','beneficiario','procurador')),
  scope             jsonb NOT NULL DEFAULT '{}'::jsonb,
  creci             text,                       -- corretor (§4.2)
  valid_range       daterange NOT NULL DEFAULT daterange(CURRENT_DATE, NULL, '[)'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  CONSTRAINT ck_party_role_creci CHECK (role <> 'corretor' OR creci IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.party_role');
CREATE INDEX ix_party_role_party ON app.party_role (party_id, role);

-- Grafo entre parties: cônjuge, sócio, representante, controlada (§4.2).
-- Base para detecção de conflito de interesse e composição de garantia.
CREATE TABLE app.relationship (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  from_party_id     uuid NOT NULL REFERENCES app.party(id),
  to_party_id       uuid NOT NULL REFERENCES app.party(id),
  kind              text NOT NULL CHECK (kind IN (
                      'conjuge','socio','representante','controlada','procurador','dependente')),
  detail            jsonb NOT NULL DEFAULT '{}'::jsonb,
  valid_range       daterange NOT NULL DEFAULT daterange(CURRENT_DATE, NULL, '[)'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  CONSTRAINT ck_relationship_distinct CHECK (from_party_id <> to_party_id)
);
SELECT app.enable_tenant_rls('app.relationship');

-- ---------------------------------------------------------------------------
-- Property e PropertyUnit (§4.3, P-02). Contratos vinculam-se a UNIDADES, não a
-- propriedades — sem isso, vacância por metro quadrado é incalculável.
-- ---------------------------------------------------------------------------
CREATE TABLE app.property (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id       uuid NOT NULL REFERENCES app.organization(id),
  code                  text NOT NULL,
  registry_number       text,                   -- matrícula
  registry_office       text,                   -- cartório
  jurisdiction          text,                   -- comarca
  municipal_reg         text,                   -- inscrição municipal
  taxpayer_reg          text,                   -- inscrição de contribuinte
  address               jsonb NOT NULL DEFAULT '{}'::jsonb,
  geo_lat               numeric(10,7),
  geo_lng               numeric(10,7),
  typology              text NOT NULL CHECK (typology IN (
                          'residencial','comercial','industrial','terreno','rural','misto','galpao','laje')),
  -- §2.1: o núcleo opera os dois regimes; isto não é módulo, é enum.
  regime_titularidade   text NOT NULL CHECK (regime_titularidade IN (
                          'proprio','terceiro_administrado','terceiro_locado')),
  operational_status    text NOT NULL DEFAULT 'ativo' CHECK (operational_status IN (
                          'ativo','em_obra','indisponivel','alienado')),
  is_synthetic          boolean NOT NULL DEFAULT false,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  CONSTRAINT uq_property_code UNIQUE (organization_id, code)
);
SELECT app.enable_tenant_rls('app.property');

CREATE TABLE app.property_unit (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_id       uuid NOT NULL REFERENCES app.property(id),
  code              text NOT NULL,              -- "cj. 904"
  label             text,
  floor             text,
  leasable_area_m2  numeric(12,4),
  status            text NOT NULL DEFAULT 'vago'
                      CHECK (status IN ('vago','locado','indisponivel','uso_proprio','em_reforma')),
  vacant_since      date,
  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  CONSTRAINT uq_property_unit_code UNIQUE (property_id, code)
);
SELECT app.enable_tenant_rls('app.property_unit');
CREATE INDEX ix_property_unit_property ON app.property_unit (property_id) WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- Ownership (§4.3 + sessão zero C-05).
-- A soma das frações ideais vale 1 POR NATUREZA de titularidade, não
-- globalmente: usufrutuário e nu-proprietário detêm posições sobre o mesmo
-- 100% do bem, com naturezas distintas — somá-las daria 2.
-- ---------------------------------------------------------------------------
CREATE TABLE app.ownership (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_id       uuid NOT NULL REFERENCES app.property(id),
  party_id          uuid REFERENCES app.party(id),
  legal_entity_id   uuid REFERENCES app.legal_entity(id),
  nature            text NOT NULL CHECK (nature IN ('plena','nua','usufruto','fiduciaria')),
  ideal_fraction    numeric(9,6) NOT NULL CHECK (ideal_fraction > 0 AND ideal_fraction <= 1),
  valid_range       daterange NOT NULL,
  acquisition_doc   text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  CONSTRAINT ck_ownership_titular CHECK (num_nonnulls(party_id, legal_entity_id) = 1),
  CONSTRAINT ck_ownership_range   CHECK (NOT isempty(valid_range)),
  -- O mesmo titular não pode ter duas vigências sobrepostas na mesma natureza.
  CONSTRAINT ex_ownership_overlap EXCLUDE USING gist (
    property_id WITH =, nature WITH =,
    (COALESCE(party_id, legal_entity_id)) WITH =,
    valid_range WITH &&
  ) WHERE (deleted_at IS NULL)
);
SELECT app.enable_tenant_rls('app.ownership');
CREATE INDEX ix_ownership_property ON app.ownership (property_id, nature) WHERE deleted_at IS NULL;

-- Invariante de soma. Não é expressável em CHECK: exige agregação sobre a
-- tabela. CONSTRAINT TRIGGER DEFERRABLE INITIALLY DEFERRED para que um lote que
-- coletivamente soma 1 não falhe na primeira linha inserida.
CREATE FUNCTION app.check_ownership_shares() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  v_property uuid := COALESCE(NEW.property_id, OLD.property_id);
  v_nature   text := COALESCE(NEW.nature, OLD.nature);
  bad        record;
BEGIN
  -- A soma é uma função constante por partes do tempo; só pode mudar nos
  -- extremos das vigências. Verificar nesses pontos é suficiente e completo.
  FOR bad IN
    WITH boundaries AS (
      SELECT lower(valid_range) AS t FROM app.ownership
        WHERE property_id = v_property AND nature = v_nature
          AND deleted_at IS NULL AND lower(valid_range) IS NOT NULL
      UNION
      SELECT upper(valid_range) FROM app.ownership
        WHERE property_id = v_property AND nature = v_nature
          AND deleted_at IS NULL AND upper(valid_range) IS NOT NULL
    )
    SELECT b.t, SUM(o.ideal_fraction) AS total
      FROM boundaries b
      JOIN app.ownership o
        ON o.property_id = v_property AND o.nature = v_nature
       AND o.deleted_at IS NULL AND o.valid_range @> b.t
     GROUP BY b.t
    HAVING SUM(o.ideal_fraction) <> 1
  LOOP
    RAISE EXCEPTION
      'soma de fracao ideal = % em % para o imovel % (natureza %); exigido exatamente 1 (CLAUDE.md §4.3)',
      bad.total, bad.t, v_property, v_nature
      USING ERRCODE = 'check_violation';
  END LOOP;

  -- `plena` é mutuamente exclusiva com `nua`/`usufruto` no mesmo recorte.
  IF v_nature IN ('plena','nua','usufruto') THEN
    PERFORM 1
      FROM app.ownership a
      JOIN app.ownership b2
        ON b2.property_id = a.property_id AND b2.valid_range && a.valid_range
     WHERE a.property_id = v_property
       AND a.deleted_at IS NULL AND b2.deleted_at IS NULL
       AND a.nature = 'plena' AND b2.nature IN ('nua','usufruto');
    IF FOUND THEN
      RAISE EXCEPTION
        'imovel % tem titularidade plena sobreposta a nua/usufruto (CLAUDE.md §4.3)', v_property
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_ownership_shares
  AFTER INSERT OR UPDATE OR DELETE ON app.ownership
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.check_ownership_shares();

-- ---------------------------------------------------------------------------
-- Dimensões, características, concessionárias, avaliações, encargos recorrentes
-- ---------------------------------------------------------------------------
CREATE TABLE app.property_measurement (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_id       uuid REFERENCES app.property(id),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  kind              text NOT NULL CHECK (kind IN (
                      'construida','util','privativa','terreno','testada','pe_direito','comum')),
  value             numeric(12,4) NOT NULL,
  unit              text NOT NULL DEFAULT 'm2',
  standard          text,                       -- norma de medição declarada (§4.3)
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT ck_measurement_target CHECK (num_nonnulls(property_id, property_unit_id) = 1)
);
SELECT app.enable_tenant_rls('app.property_measurement');

CREATE TABLE app.property_feature (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_id       uuid REFERENCES app.property(id),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  feature_key       text NOT NULL,              -- elevador, mezanino, esquina…
  value_text        text,
  value_number      numeric(18,4),
  value_bool        boolean,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT ck_feature_target CHECK (num_nonnulls(property_id, property_unit_id) = 1)
);
SELECT app.enable_tenant_rls('app.property_feature');
CREATE INDEX ix_property_feature_key ON app.property_feature (organization_id, feature_key);

CREATE TABLE app.utility (                       -- P-03
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_id       uuid NOT NULL REFERENCES app.property(id),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  utility_type      text NOT NULL CHECK (utility_type IN ('agua','energia','gas','telecom','esgoto')),
  provider_name     text NOT NULL,
  installation_code text,                        -- matrícula / UC
  customer_code     text,
  account_holder    text,
  payment_liability text NOT NULL DEFAULT 'locatario'
                      CHECK (payment_liability IN ('locador','locatario','condominio','organizacao')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid, updated_by uuid, deleted_at timestamptz
);
SELECT app.enable_tenant_rls('app.utility');

CREATE TABLE app.valuation (                     -- P-04
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_id       uuid REFERENCES app.property(id),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  valued_on         date NOT NULL,
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  method            text NOT NULL CHECK (method IN ('comparativo','renda','custo','involutivo')),
  source            text NOT NULL,
  responsible       text,
  document_id       uuid,                        -- laudo anexo
  -- Aluguel de mercado estimado: base do MTM gap (§5.8).
  market_rent_cents bigint CHECK (market_rent_cents IS NULL OR market_rent_cents > 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT ck_valuation_target CHECK (num_nonnulls(property_id, property_unit_id) = 1)
);
SELECT app.enable_tenant_rls('app.valuation');
CREATE INDEX ix_valuation_series ON app.valuation (property_id, valued_on DESC);

-- P-02: o imóvel vago permanece ativo acumulando encargos, sem exigir contrato.
CREATE TABLE app.recurring_charge (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES app.organization(id),
  property_id       uuid NOT NULL REFERENCES app.property(id),
  property_unit_id  uuid REFERENCES app.property_unit(id),
  charge_type       text NOT NULL CHECK (charge_type IN (
                      'iptu','condominio','taxa_lixo','seguro','associacao','outro')),
  description       text NOT NULL,
  amount_cents      bigint NOT NULL CHECK (amount_cents >= 0),
  periodicity       text NOT NULL CHECK (periodicity IN ('mensal','anual','parcelado')),
  installments      int  CHECK (installments IS NULL OR installments > 0),
  due_day           int  CHECK (due_day BETWEEN 1 AND 31),
  liability         text NOT NULL DEFAULT 'locatario'
                      CHECK (liability IN ('locador','locatario','organizacao')),
  valid_range       daterange NOT NULL DEFAULT daterange(CURRENT_DATE, NULL, '[)'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid, updated_by uuid, deleted_at timestamptz,
  CONSTRAINT ck_recurring_installments
    CHECK (periodicity <> 'parcelado' OR installments IS NOT NULL)
);
SELECT app.enable_tenant_rls('app.recurring_charge');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'app.party','app.party_role','app.relationship','app.property','app.property_unit',
    'app.ownership','app.property_measurement','app.property_feature','app.utility',
    'app.valuation','app.recurring_charge'
  ] LOOP
    PERFORM app.attach_audit(t::regclass, t IN ('app.party','app.ownership'));
    EXECUTE format(
      'CREATE TRIGGER trg_updated_at BEFORE UPDATE ON %s
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA app TO app_rw;
