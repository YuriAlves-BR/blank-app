-- Reversão: volta ao JOIN direto do 0008, que multiplica a unidade por
-- contrato ativo. O estado anterior é defeituoso; restaurá-lo é o que torna a
-- migration reversível.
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

GRANT SELECT ON semantic.vw_rent_roll TO app_ro_semantic, app_rw;
