-- ---------------------------------------------------------------------------
-- 0022 · `vw_rent_roll` volta a respeitar seu próprio grão.
--
-- O dicionário declara "uma linha por unidade locável" (§8.5), e a vacância
-- física da §5.8 divide m² vago por m² LOCÁVEL contando linhas desta view.
-- O `LEFT JOIN app.contract`, porém, multiplicava a unidade por quantos
-- contratos ativos ela tivesse.
--
-- Não é hipótese de laboratório: a §2.1 descreve como caso de primeira classe o
-- imóvel alugado de terceiro pela organização e subalugado adiante — um
-- `head_lease` e um `lease` sobre a MESMA unidade, ambos vigentes. Nessa
-- configuração a unidade aparecia duas vezes, e a vacância física, a receita
-- contratada e o WALT saíam todos inflados. Um erro de dobro numa métrica de
-- portfólio não parece erro: parece um portfólio maior.
--
-- Correção: um contrato por unidade, escolhido deterministicamente.
--
--   · Apenas `kind = 'lease'`. Rent roll é RECEITA; `head_lease` é a posição de
--     locatário da organização, que é custo e vive no IFRS 16 (§5.7). Somá-lo à
--     receita contratada seria contar a despesa como faturamento.
--   · Entre vários, o de término mais distante — o que de fato governa a
--     ocupação da unidade hoje.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW semantic.vw_rent_roll AS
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
  (upper(c.valid_range) - 1)    AS contract_end,
  lt.current_rent_cents,
  lt.index_code,
  lt.due_day,
  lt.purpose,
  tenant.legal_name             AS tenant_name,
  tenant.id                     AS tenant_party_id,
  v.market_rent_cents,
  CASE WHEN v.market_rent_cents > 0
       THEN round(lt.current_rent_cents::numeric / v.market_rent_cents - 1, 6)
  END                           AS mtm_gap,
  CASE
    WHEN c.id IS NULL THEN 'sem_contrato'
    WHEN upper(c.valid_range) IS NULL THEN 'indeterminado'
    WHEN upper(c.valid_range) <= CURRENT_DATE THEN 'vencido'
    WHEN upper(c.valid_range) <= CURRENT_DATE + 90  THEN 'critico'
    WHEN upper(c.valid_range) <= CURRENT_DATE + 180 THEN 'atencao'
    ELSE 'confortavel'
  END                           AS vigencia_semaforo,
  (lt.purpose = 'nao_residencial'
    AND upper(c.valid_range) IS NOT NULL
    AND upper(c.valid_range) BETWEEN CURRENT_DATE + 180 AND CURRENT_DATE + 365)
                                AS janela_renovatoria_art51
FROM app.property_unit pu
JOIN app.property p ON p.id = pu.property_id AND p.deleted_at IS NULL
-- LATERAL com LIMIT 1: o grão da view passa a ser garantido pela estrutura da
-- consulta, e não pela esperança de que nenhuma unidade tenha dois contratos.
LEFT JOIN LATERAL (
  SELECT ct.id, ct.code, ct.state, ct.valid_range
    FROM app.contract ct
   WHERE ct.property_unit_id = pu.id
     AND ct.deleted_at IS NULL
     AND ct.kind = 'lease'
     AND ct.state IN ('vigente','em_reajuste','em_renovacao','em_rescisao','em_cobranca_judicial')
   ORDER BY upper(ct.valid_range) DESC NULLS FIRST, ct.created_at DESC
   LIMIT 1
) c ON true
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

GRANT SELECT ON semantic.vw_rent_roll TO app_ro_semantic, app_rw;
