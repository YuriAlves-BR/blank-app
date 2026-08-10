-- 0005 · Índices econômicos.
-- Referências: CLAUDE.md §4.7, §5.2, P-05.
-- A publicação é um snapshot IMUTÁVEL. Revisão pela fonte gera nova publicação
-- com `supersedes`, jamais alteração da anterior — é isso que torna o reajuste
-- defensável meses depois.

CREATE TABLE app.economic_index (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text NOT NULL UNIQUE CHECK (code IN (
                  'IPCA','IGPM','INPC','IGPDI','INCC','IVAR','SELIC','CDI','TR')),
  name          text NOT NULL,
  source        text NOT NULL CHECK (source IN ('IBGE/SIDRA','FGV','BCB/SGS')),
  source_series text,                            -- código da série na fonte
  unit          text NOT NULL DEFAULT 'percent_month',
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Tabela global (não multi-tenant): IPCA é o mesmo para toda organização.

CREATE TABLE app.index_publication (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  economic_index_id uuid NOT NULL REFERENCES app.economic_index(id),
  competence        date NOT NULL,               -- primeiro dia da competência
  value_percent     numeric(12,6) NOT NULL,      -- variação percentual do mês
  published_at      timestamptz NOT NULL,        -- quando a fonte publicou
  collected_at      timestamptz NOT NULL DEFAULT now(),  -- quando coletamos (§8.2 exibe)
  source            text NOT NULL,
  source_payload    jsonb NOT NULL DEFAULT '{}'::jsonb,  -- resposta bruta, para auditoria
  supersedes_id     uuid REFERENCES app.index_publication(id),
  superseded_at     timestamptz,
  is_synthetic      boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  CONSTRAINT ck_index_publication_competence
    CHECK (competence = date_trunc('month', competence)::date)
);

-- Uma única publicação vigente por índice/competência; as superadas permanecem.
CREATE UNIQUE INDEX uq_index_publication_current
  ON app.index_publication (economic_index_id, competence)
  WHERE superseded_at IS NULL;

CREATE INDEX ix_index_publication_lookup
  ON app.index_publication (economic_index_id, competence DESC)
  WHERE superseded_at IS NULL;

-- Imutabilidade (§4.7): a única alteração admitida é marcar como superada.
CREATE FUNCTION app.index_publication_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'publicacao de indice nao e deletavel (CLAUDE.md §4.7)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF ROW(NEW.economic_index_id, NEW.competence, NEW.value_percent,
         NEW.published_at, NEW.collected_at, NEW.source)
     IS DISTINCT FROM
     ROW(OLD.economic_index_id, OLD.competence, OLD.value_percent,
         OLD.published_at, OLD.collected_at, OLD.source) THEN
    RAISE EXCEPTION
      'publicacao de indice e imutavel; revisao da fonte exige nova publicacao com supersedes (CLAUDE.md §4.7)'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_index_publication_immutable
  BEFORE UPDATE OR DELETE ON app.index_publication
  FOR EACH ROW EXECUTE FUNCTION app.index_publication_immutable();

-- Pendência de coleta: publicação faltante interrompe o reajuste e notifica
-- (§5.2 passo 2). Estimativa, interpolação ou substituição são proibidas.
CREATE TABLE app.index_collection_run (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  economic_index_id uuid NOT NULL REFERENCES app.economic_index(id),
  competence        date NOT NULL,
  state             text NOT NULL CHECK (state IN ('pendente','coletado','indisponivel','erro')),
  attempts          int  NOT NULL DEFAULT 0,
  last_attempt_at   timestamptz,
  last_error        text,
  publication_id    uuid REFERENCES app.index_publication(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_index_collection UNIQUE (economic_index_id, competence)
);

INSERT INTO app.economic_index (code, name, source, source_series, unit) VALUES
  ('IPCA',  'Índice Nacional de Preços ao Consumidor Amplo', 'IBGE/SIDRA', '1737/63',  'percent_month'),
  ('IGPM',  'Índice Geral de Preços — Mercado',              'BCB/SGS',    '189',      'percent_month'),
  ('INPC',  'Índice Nacional de Preços ao Consumidor',       'IBGE/SIDRA', '1736/44',  'percent_month'),
  ('IGPDI', 'Índice Geral de Preços — Disponibilidade Interna','BCB/SGS',  '190',      'percent_month'),
  ('INCC',  'Índice Nacional de Custo da Construção',        'BCB/SGS',    '192',      'percent_month'),
  ('IVAR',  'Índice de Variação de Aluguéis Residenciais',   'FGV',        'IVAR',     'percent_month'),
  ('SELIC', 'Taxa SELIC',                                    'BCB/SGS',    '4390',     'percent_month'),
  ('CDI',   'Certificado de Depósito Interbancário',         'BCB/SGS',    '4391',     'percent_month'),
  ('TR',    'Taxa Referencial',                              'BCB/SGS',    '226',      'percent_month');

GRANT SELECT ON app.economic_index, app.index_publication, app.index_collection_run TO app_rw;
GRANT INSERT, UPDATE ON app.index_publication, app.index_collection_run TO app_rw;
