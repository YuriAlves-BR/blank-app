-- 0008 · Camada semântica.
-- Referências: CLAUDE.md §5.8, §7.4 · sessão zero Parte C, divergência 2
-- (a camada semântica sobe da fase 8 para logo após Finance I, porque §5.8
-- determina que a métrica seja definida uma única vez).
--
-- Regras desta camada:
--   · As views rodam com os privilégios do DONO (security_invoker desligado, o
--     padrão), de modo que `app_ro_semantic` NÃO precisa — e não recebe —
--     qualquer GRANT sobre as tabelas transacionais. É o que torna o §7.4
--     literal: "acesso a tabela transacional é bloqueado por permissão de
--     banco, não por instrução no prompt".
--   · O isolamento continua valendo porque as tabelas base têm FORCE ROW LEVEL
--     SECURITY — a política se aplica inclusive ao dono — e a política lê
--     `current_setting('app.organization_id')`, que é estado de SESSÃO, definido
--     por quem conecta. O corretor recebe apenas a própria carteira sem que isso
--     dependa do comportamento do modelo.

CREATE SCHEMA IF NOT EXISTS semantic;

-- Dicionário de dados legível (§7.4). O copiloto lê isto para saber o que existe
-- e recusar o que não existe, em vez de aproximar.
CREATE TABLE semantic.dictionary (
  view_name    text NOT NULL,
  column_name  text NOT NULL,
  description  text NOT NULL,
  data_type    text NOT NULL,
  grain        text NOT NULL,
  PRIMARY KEY (view_name, column_name)
);

CREATE TABLE semantic.model_version (
  version      text PRIMARY KEY,
  released_at  timestamptz NOT NULL DEFAULT now(),
  notes        text NOT NULL
);
INSERT INTO semantic.model_version (version, notes)
  VALUES ('1.0.0', 'Camada semântica inicial: rent roll, vacância, reajustes previstos, carteira por beneficiário.');

-- ---------------------------------------------------------------------------
-- vw_rent_roll — grão: uma linha por unidade locável.
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_rent_roll AS
SELECT
  pu.organization_id,
  pu.id                         AS property_unit_id,
  p.code                        AS property_code,
  pu.code                       AS unit_code,
  p.address ->> 'logradouro'    AS street,
  p.address ->> 'municipio'     AS city,
  p.address ->> 'uf'            AS state,
  p.typology,
  p.regime_titularidade,
  pu.leasable_area_m2,
  pu.status                     AS unit_status,
  c.id                          AS contract_id,
  c.code                        AS contract_code,
  c.state                       AS contract_state,
  lower(c.valid_range)          AS contract_start,
  (upper(c.valid_range) - 1)    AS contract_end,   -- último dia INCLUÍDO
  lt.current_rent_cents,
  lt.index_code,
  lt.due_day,
  lt.purpose,
  tenant.legal_name             AS tenant_name,
  tenant.id                     AS tenant_party_id,
  v.market_rent_cents,
  -- MTM gap (§5.8): contratado ÷ avaliação vigente − 1
  CASE WHEN v.market_rent_cents > 0
       THEN round(lt.current_rent_cents::numeric / v.market_rent_cents - 1, 6)
  END                           AS mtm_gap,
  -- Semáforo de vigência (P-12)
  CASE
    WHEN c.id IS NULL THEN 'sem_contrato'
    WHEN upper(c.valid_range) IS NULL THEN 'indeterminado'
    WHEN upper(c.valid_range) <= CURRENT_DATE THEN 'vencido'
    WHEN upper(c.valid_range) <= CURRENT_DATE + 90  THEN 'critico'
    WHEN upper(c.valid_range) <= CURRENT_DATE + 180 THEN 'atencao'
    ELSE 'confortavel'
  END                           AS vigencia_semaforo,
  -- Janela do art. 51 (não residencial: 12 a 6 meses antes do término)
  (lt.purpose = 'nao_residencial'
    AND upper(c.valid_range) IS NOT NULL
    AND upper(c.valid_range) BETWEEN CURRENT_DATE + 180 AND CURRENT_DATE + 365)
                                AS janela_renovatoria_art51
FROM app.property_unit pu
JOIN app.property p        ON p.id = pu.property_id AND p.deleted_at IS NULL
LEFT JOIN app.contract c   ON c.property_unit_id = pu.id
                          AND c.deleted_at IS NULL
                          AND c.state IN ('vigente','em_reajuste','em_renovacao','em_rescisao','em_cobranca_judicial')
LEFT JOIN app.lease_terms lt ON lt.contract_id = c.id
LEFT JOIN LATERAL (
  SELECT pt.id, pt.legal_name
    FROM app.contract_party cp
    JOIN app.party pt ON pt.id = cp.party_id
   WHERE cp.contract_id = c.id AND cp.role = 'locatario' AND cp.deleted_at IS NULL
   LIMIT 1
) tenant ON true
LEFT JOIN LATERAL (
  SELECT val.market_rent_cents
    FROM app.valuation val
   WHERE (val.property_unit_id = pu.id OR val.property_id = p.id)
     AND val.deleted_at IS NULL AND val.market_rent_cents IS NOT NULL
   ORDER BY val.valued_on DESC LIMIT 1
) v ON true
WHERE pu.deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- vw_vacancia — grão: uma linha por organização/regime/tipologia.
-- Física (m² vago ÷ m² locável) e financeira (potencial não realizado).
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_vacancia AS
SELECT
  organization_id,
  regime_titularidade,
  typology,
  COUNT(*)                                                        AS unidades,
  COUNT(*) FILTER (WHERE contract_id IS NULL)                     AS unidades_vagas,
  COALESCE(SUM(leasable_area_m2), 0)                              AS area_locavel_m2,
  COALESCE(SUM(leasable_area_m2) FILTER (WHERE contract_id IS NULL), 0) AS area_vaga_m2,
  CASE WHEN COALESCE(SUM(leasable_area_m2), 0) > 0
       THEN round(COALESCE(SUM(leasable_area_m2) FILTER (WHERE contract_id IS NULL), 0)
                  / SUM(leasable_area_m2), 6) END                 AS vacancia_fisica,
  COALESCE(SUM(current_rent_cents), 0)                            AS receita_contratada_cents,
  COALESCE(SUM(market_rent_cents) FILTER (WHERE contract_id IS NULL), 0) AS potencial_nao_realizado_cents,
  CASE WHEN COALESCE(SUM(COALESCE(current_rent_cents, market_rent_cents)), 0) > 0
       THEN round(COALESCE(SUM(market_rent_cents) FILTER (WHERE contract_id IS NULL), 0)::numeric
                  / SUM(COALESCE(current_rent_cents, market_rent_cents)), 6) END AS vacancia_financeira
FROM semantic.vw_rent_roll
GROUP BY organization_id, regime_titularidade, typology;

-- ---------------------------------------------------------------------------
-- vw_reajustes_previstos — grão: uma linha por contrato com reajuste na janela.
-- Alimenta o monitor de índice ausente (§7.5) e o simulador (§7.6).
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_reajustes_previstos AS
WITH base AS (
  SELECT
    c.organization_id, c.id AS contract_id, c.code AS contract_code,
    lt.index_code, lt.readjust_period_months, lt.index_lag_months,
    lt.current_rent_cents, lt.rounding_policy, lt.deflation_floor,
    COALESCE(lt.last_readjusted_on, lower(c.valid_range)) AS base_date
  FROM app.contract c
  JOIN app.lease_terms lt ON lt.contract_id = c.id
  WHERE c.deleted_at IS NULL
    AND c.state IN ('vigente','em_reajuste')
    AND lt.index_code IS NOT NULL
)
SELECT
  b.*,
  (b.base_date + (b.readjust_period_months || ' months')::interval)::date AS proxima_data,
  ((b.base_date + (b.readjust_period_months || ' months')::interval)::date
     - CURRENT_DATE)                                                       AS dias_ate_aniversario,
  -- Competência final da janela de acumulação, após a defasagem (§5.2).
  (date_trunc('month',
     (b.base_date + (b.readjust_period_months || ' months')::interval)
     - (b.index_lag_months || ' months')::interval))::date                 AS competencia_final,
  -- Quantas das N publicações exigidas já existem. Faltando alguma, o reajuste
  -- é BLOQUEADO — estimativa e interpolação são proibidas (§5.2 passo 2).
  (SELECT COUNT(*) FROM app.index_publication ip
     JOIN app.economic_index ei ON ei.id = ip.economic_index_id
    WHERE ei.code = b.index_code AND ip.superseded_at IS NULL
      AND ip.competence > (date_trunc('month',
            (b.base_date + (b.readjust_period_months || ' months')::interval)
            - (b.index_lag_months || ' months')::interval)
            - (b.readjust_period_months || ' months')::interval)::date
      AND ip.competence <= (date_trunc('month',
            (b.base_date + (b.readjust_period_months || ' months')::interval)
            - (b.index_lag_months || ' months')::interval))::date
  )                                                                        AS publicacoes_disponiveis,
  b.readjust_period_months                                                 AS publicacoes_exigidas
FROM base b;

-- ---------------------------------------------------------------------------
-- vw_inadimplencia_aging — grão: um título em aberto. Faixas de 30 dias (§5.8).
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_inadimplencia_aging AS
SELECT
  r.organization_id,
  r.legal_entity_id,
  r.id                                   AS receivable_id,
  r.contract_id,
  c.code                                 AS contract_code,
  r.payer_party_id,
  pay.legal_name                         AS payer_name,
  r.competence,
  r.due_date,
  r.total_cents,
  r.settled_cents,
  (r.total_cents - r.settled_cents)      AS open_cents,
  (CURRENT_DATE - r.due_date)            AS dias_atraso,
  CASE
    WHEN CURRENT_DATE <= r.due_date          THEN 'a_vencer'
    WHEN CURRENT_DATE - r.due_date <= 30     THEN 'atraso_ate_30'
    WHEN CURRENT_DATE - r.due_date <= 60     THEN 'atraso_31_60'
    WHEN CURRENT_DATE - r.due_date <= 90     THEN 'atraso_61_90'
    ELSE 'atraso_90_mais'
  END                                    AS faixa
FROM app.receivable r
LEFT JOIN app.contract c ON c.id = r.contract_id
LEFT JOIN app.party pay  ON pay.id = r.payer_party_id
WHERE r.deleted_at IS NULL
  AND r.state IN ('emitido','parcial')
  AND r.total_cents > r.settled_cents;

-- ---------------------------------------------------------------------------
-- vw_carteira_por_beneficiario — grão: beneficiário × competência.
-- Responde ao Aceite 7 ("inadimplência acima de 60 dias por beneficiário").
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_carteira_por_beneficiario AS
SELECT
  cb.organization_id,
  cb.id                                   AS beneficiary_id,
  COALESCE(pt.legal_name, le.legal_name)  AS beneficiary_name,
  cb.tax_regime,
  a.competence,
  COUNT(DISTINCT a.contract_id)           AS contratos,
  SUM(a.open_cents)                       AS aberto_cents,
  SUM(a.open_cents) FILTER (WHERE a.dias_atraso > 60) AS aberto_60_mais_cents
FROM app.contract_beneficiary cb
LEFT JOIN app.party        pt ON pt.id = cb.party_id
LEFT JOIN app.legal_entity le ON le.id = cb.legal_entity_id
JOIN semantic.vw_inadimplencia_aging a ON a.contract_id = cb.contract_id
WHERE cb.deleted_at IS NULL
GROUP BY cb.organization_id, cb.id, COALESCE(pt.legal_name, le.legal_name), cb.tax_regime, a.competence;

INSERT INTO semantic.dictionary (view_name, column_name, description, data_type, grain) VALUES
 ('vw_rent_roll','property_unit_id','Identificador da unidade locável','uuid','unidade'),
 ('vw_rent_roll','current_rent_cents','Aluguel vigente em centavos, após o último reajuste aplicado','bigint','unidade'),
 ('vw_rent_roll','mtm_gap','Aluguel contratado ÷ aluguel de mercado da última avaliação − 1','numeric','unidade'),
 ('vw_rent_roll','contract_end','Último dia de vigência incluído (limite superior do daterange menos um dia)','date','unidade'),
 ('vw_rent_roll','vigencia_semaforo','Classificação por proximidade de término (P-12)','text','unidade'),
 ('vw_rent_roll','janela_renovatoria_art51','Contrato não residencial entre 12 e 6 meses do término (art. 51 Lei 8.245/91)','boolean','unidade'),
 ('vw_vacancia','vacancia_fisica','m² vago ÷ m² locável','numeric','organização×regime×tipologia'),
 ('vw_vacancia','vacancia_financeira','Aluguel potencial não realizado ÷ potencial total','numeric','organização×regime×tipologia'),
 ('vw_reajustes_previstos','publicacoes_disponiveis','Publicações de índice já coletadas na janela de acumulação','bigint','contrato'),
 ('vw_reajustes_previstos','publicacoes_exigidas','Publicações necessárias = periodicidade em meses','integer','contrato'),
 ('vw_inadimplencia_aging','faixa','Faixa de atraso em janelas de 30 dias','text','título'),
 ('vw_inadimplencia_aging','open_cents','Saldo em aberto do título, em centavos','bigint','título'),
 ('vw_carteira_por_beneficiario','aberto_60_mais_cents','Saldo em aberto com mais de 60 dias de atraso','bigint','beneficiário×competência');

-- §7.4: o copiloto acessa exclusivamente esta camada.
GRANT USAGE  ON SCHEMA semantic TO app_ro_semantic, app_rw;
GRANT SELECT ON ALL TABLES IN SCHEMA semantic TO app_ro_semantic, app_rw;

-- E NADA além dela. Verificado pela suíte de segurança (§12.7): uma tentativa
-- de `SELECT * FROM app.contract` com este role tem de falhar por privilégio.
REVOKE ALL ON ALL TABLES IN SCHEMA app FROM app_ro_semantic;
REVOKE ALL ON SCHEMA app FROM app_ro_semantic;
