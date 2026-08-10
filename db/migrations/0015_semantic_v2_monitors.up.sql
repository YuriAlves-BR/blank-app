-- 0015 · Camada semântica v2 e catálogo de monitores.
-- Referências: CLAUDE.md §5.8, §7.4, §7.5, P-13, P-14, Aceites 7 e 8.
--
-- §5.8: as métricas são "definidas de forma única na camada semântica e
-- consumidas por dashboard, copiloto e exportação — sem reimplementação". Por
-- isso os MONITORES também leem daqui: a mesma definição que o painel mostra é
-- a que dispara a pendência, e não há como divergirem.

UPDATE semantic.model_version SET notes = notes WHERE version = '1.0.0';
INSERT INTO semantic.model_version (version, notes)
  VALUES ('1.1.0', 'Repasse, DRE gerencial, aging por beneficiário, carrego do vago, WALT, orçado × realizado, janelas legais, conciliação e cartões.');

-- ---------------------------------------------------------------------------
-- vw_repasse — grão: repasse (contrato × beneficiário × competência).
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_repasse AS
SELECT
  p.organization_id,
  p.id                                  AS payout_id,
  p.competence,
  p.state,
  c.code                                AS contract_code,
  c.id                                  AS contract_id,
  COALESCE(pt.legal_name, le.legal_name) AS beneficiary_name,
  cb.id                                 AS beneficiary_id,
  cb.tax_regime,
  p.net_cents,
  p.calculation_id,
  SUM(pl.amount_cents) FILTER (WHERE pl.kind = 'aluguel_bruto')      AS aluguel_bruto_cents,
  SUM(pl.amount_cents) FILTER (WHERE pl.kind = 'encargo_repassavel') AS encargos_cents,
  SUM(pl.amount_cents) FILTER (WHERE pl.kind = 'taxa_administracao') AS taxa_admin_cents,
  SUM(pl.amount_cents) FILTER (WHERE pl.kind = 'retencao_irrf')      AS irrf_cents,
  p.approved_at, p.paid_at
FROM app.payout p
JOIN app.contract c              ON c.id = p.contract_id
JOIN app.contract_beneficiary cb ON cb.id = p.beneficiary_id
LEFT JOIN app.party pt           ON pt.id = cb.party_id
LEFT JOIN app.legal_entity le    ON le.id = cb.legal_entity_id
LEFT JOIN app.payout_line pl     ON pl.payout_id = p.id
GROUP BY p.organization_id, p.id, p.competence, p.state, c.code, c.id,
         pt.legal_name, le.legal_name, cb.id, cb.tax_regime, p.net_cents,
         p.calculation_id, p.approved_at, p.paid_at;

-- ---------------------------------------------------------------------------
-- vw_dre_gerencial — grão: LegalEntity × competência × conta.
-- Regime de COMPETÊNCIA (L-11 da sessão zero); a apuração fiscal usa caixa.
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_dre_gerencial AS
SELECT
  le.organization_id,
  le.id                              AS legal_entity_id,
  le.legal_name                      AS legal_entity_name,
  date_trunc('month', l.competence_date)::date AS competence,
  coa.code                           AS account_code,
  coa.name                           AS account_name,
  coa.nature,
  coa.managerial_group,
  SUM(CASE WHEN coa.nature = 'receita' THEN
        CASE WHEN l.direction = 'credito' THEN l.amount_cents ELSE -l.amount_cents END
      ELSE
        CASE WHEN l.direction = 'debito'  THEN l.amount_cents ELSE -l.amount_cents END
      END)                           AS amount_cents,
  COUNT(*)                           AS entry_count
FROM app.ledger_entry l
JOIN app.legal_entity le      ON le.id = l.legal_entity_id
JOIN app.chart_of_account coa ON coa.id = l.chart_account_id
WHERE l.reversal_of_id IS NULL
GROUP BY le.organization_id, le.id, le.legal_name,
         date_trunc('month', l.competence_date), coa.code, coa.name,
         coa.nature, coa.managerial_group;

-- ---------------------------------------------------------------------------
-- vw_orcado_realizado (P-13) — grão: conta × competência × dimensão.
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_orcado_realizado AS
WITH realizado AS (
  SELECT organization_id, legal_entity_id, account_code, competence,
         SUM(amount_cents) AS realizado_cents
    FROM semantic.vw_dre_gerencial
   GROUP BY organization_id, legal_entity_id, account_code, competence
)
SELECT
  COALESCE(r.organization_id, b.organization_id)   AS organization_id,
  COALESCE(r.legal_entity_id, b.legal_entity_id)   AS legal_entity_id,
  COALESCE(r.account_code, coa.code)               AS account_code,
  COALESCE(r.competence, b.competence)             AS competence,
  COALESCE(b.amount_cents, 0)                      AS orcado_cents,
  COALESCE(r.realizado_cents, 0)                   AS realizado_cents,
  COALESCE(r.realizado_cents, 0) - COALESCE(b.amount_cents, 0) AS desvio_cents,
  CASE WHEN COALESCE(b.amount_cents, 0) <> 0
       THEN round(COALESCE(r.realizado_cents, 0)::numeric / b.amount_cents - 1, 6) END
                                                   AS desvio_pct
FROM realizado r
FULL OUTER JOIN (
  SELECT bu.organization_id, bu.legal_entity_id, bu.chart_account_id,
         date_trunc('month', bu.competence)::date AS competence,
         SUM(bu.amount_cents) AS amount_cents
    FROM app.budget bu WHERE bu.deleted_at IS NULL
   GROUP BY bu.organization_id, bu.legal_entity_id, bu.chart_account_id,
            date_trunc('month', bu.competence)
) b ON b.organization_id = r.organization_id
   AND b.competence = r.competence
LEFT JOIN app.chart_of_account coa ON coa.id = b.chart_account_id;

-- ---------------------------------------------------------------------------
-- vw_carrego_vago — custo de carrego do imóvel vago (§5.8, monitor "vago custoso").
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_carrego_vago AS
SELECT
  pu.organization_id,
  pu.id                                 AS property_unit_id,
  p.code                                AS property_code,
  pu.code                               AS unit_code,
  pu.vacant_since,
  CASE WHEN pu.vacant_since IS NOT NULL THEN CURRENT_DATE - pu.vacant_since END AS dias_vago,
  COALESCE(SUM(rc.amount_cents) FILTER (
    WHERE rc.liability IN ('locador','organizacao') AND rc.periodicity = 'mensal'), 0)
                                        AS carrego_mensal_cents,
  COALESCE(SUM(rc.amount_cents) FILTER (
    WHERE rc.liability IN ('locador','organizacao') AND rc.periodicity <> 'mensal')
    / NULLIF(12, 0), 0)                 AS carrego_anualizado_mensal_cents
FROM app.property_unit pu
JOIN app.property p ON p.id = pu.property_id
LEFT JOIN app.recurring_charge rc
       ON (rc.property_unit_id = pu.id OR (rc.property_unit_id IS NULL AND rc.property_id = p.id))
      AND rc.deleted_at IS NULL
WHERE pu.deleted_at IS NULL AND pu.status = 'vago'
GROUP BY pu.organization_id, pu.id, p.code, pu.code, pu.vacant_since;

-- ---------------------------------------------------------------------------
-- vw_walt — WALT e WAULT ponderados por receita (§5.8).
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_walt AS
SELECT
  c.organization_id,
  SUM(lt.current_rent_cents)                                        AS receita_cents,
  round(SUM(lt.current_rent_cents::numeric
        * GREATEST(0, (upper(c.valid_range) - CURRENT_DATE)) / 365.0)
        / NULLIF(SUM(lt.current_rent_cents), 0), 4)                 AS walt_anos,
  round(AVG(GREATEST(0, (upper(c.valid_range) - CURRENT_DATE)) / 365.0), 4) AS wault_simples_anos,
  COUNT(*)                                                          AS contratos
FROM app.contract c
JOIN app.lease_terms lt ON lt.contract_id = c.id
WHERE c.deleted_at IS NULL AND c.state IN ('vigente','em_reajuste','em_renovacao')
  AND upper(c.valid_range) IS NOT NULL
GROUP BY c.organization_id;

-- ---------------------------------------------------------------------------
-- vw_janelas_legais — art. 51 (renovatória) e art. 19 (revisional).
-- Alimenta os monitores; a detecção é DETERMINÍSTICA (§7.5).
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_janelas_legais AS
SELECT
  c.organization_id,
  c.id                                  AS contract_id,
  c.code                                AS contract_code,
  lt.purpose,
  lower(c.valid_range)                  AS inicio,
  (upper(c.valid_range) - 1)            AS termino,
  (upper(c.valid_range) - 1 - CURRENT_DATE) AS dias_para_termino,
  -- Art. 51 da Lei 8.245/91: a ação renovatória deve ser proposta entre 12 e 6
  -- meses ANTES do término. Perder a janela EXTINGUE o direito.
  (lt.purpose = 'nao_residencial'
    AND (upper(c.valid_range) - 1 - CURRENT_DATE) BETWEEN 180 AND 365)
                                        AS janela_art51,
  ((upper(c.valid_range) - 1 - CURRENT_DATE) BETWEEN 150 AND 180)
                                        AS janela_art51_encerrando,
  -- Art. 19: revisional após três anos de vigência do contrato ou do acordo.
  ((CURRENT_DATE - COALESCE(lt.last_readjusted_on, lower(c.valid_range))) >= 1095)
                                        AS trienio_art19,
  lt.current_rent_cents,
  rr.market_rent_cents,
  rr.mtm_gap
FROM app.contract c
JOIN app.lease_terms lt ON lt.contract_id = c.id
LEFT JOIN semantic.vw_rent_roll rr ON rr.contract_id = c.id
WHERE c.deleted_at IS NULL
  AND c.state IN ('vigente','em_reajuste','em_renovacao')
  AND upper(c.valid_range) IS NOT NULL;

-- ---------------------------------------------------------------------------
-- vw_garantias_expirando · vw_documentos_vencidos · vw_concentracao
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_garantias_expirando AS
SELECT
  g.organization_id, g.id AS guarantee_id, g.contract_id, c.code AS contract_code,
  g.kind, g.analysis_state,
  (upper(g.valid_range) - 1)                  AS vence_em,
  (upper(g.valid_range) - 1 - CURRENT_DATE)   AS dias_para_vencer,
  g.amount_cents
FROM app.guarantee g
JOIN app.contract c ON c.id = g.contract_id
WHERE g.deleted_at IS NULL AND c.deleted_at IS NULL
  AND c.state IN ('vigente','em_reajuste','em_renovacao')
  AND g.analysis_state = 'aprovada'
  AND upper(g.valid_range) IS NOT NULL;

CREATE VIEW semantic.vw_documentos_vencidos AS
SELECT
  dr.organization_id, dr.id AS requirement_id, dr.entity, dr.entity_id,
  dr.document_type, dr.valid_until, dr.due_date,
  dr.responsible_user_id, u.display_name AS responsible_name,
  (dr.document_id IS NULL)                                   AS ausente,
  (dr.valid_until IS NOT NULL AND dr.valid_until < CURRENT_DATE) AS vencido,
  CASE WHEN dr.valid_until IS NOT NULL THEN dr.valid_until - CURRENT_DATE END AS dias_para_vencer
FROM app.document_requirement dr
LEFT JOIN app.app_user u ON u.id = dr.responsible_user_id
WHERE dr.required;

CREATE VIEW semantic.vw_concentracao_locatario AS
WITH receita AS (
  SELECT c.organization_id, cp.party_id, p.legal_name,
         SUM(lt.current_rent_cents) AS receita_cents
    FROM app.contract c
    JOIN app.lease_terms lt   ON lt.contract_id = c.id
    JOIN app.contract_party cp ON cp.contract_id = c.id AND cp.role = 'locatario'
    JOIN app.party p           ON p.id = cp.party_id
   WHERE c.deleted_at IS NULL AND c.state IN ('vigente','em_reajuste','em_renovacao')
   GROUP BY c.organization_id, cp.party_id, p.legal_name
)
SELECT r.organization_id, r.party_id, r.legal_name AS tenant_name, r.receita_cents,
       round(r.receita_cents::numeric / NULLIF(SUM(r.receita_cents) OVER (
         PARTITION BY r.organization_id), 0), 6) AS participacao
FROM receita r;

-- ---------------------------------------------------------------------------
-- vw_deterioracao_pagamento — atraso médio crescente em 3 competências, AINDA
-- SEM inadimplência configurada (§7.5). É o monitor que age antes do problema.
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_deterioracao_pagamento AS
WITH atrasos AS (
  SELECT r.organization_id, r.contract_id, r.competence,
         AVG(GREATEST(0, s.settled_on - r.due_date))::numeric(10,2) AS atraso_medio,
         row_number() OVER (PARTITION BY r.contract_id ORDER BY r.competence DESC) AS rn
    FROM app.receivable r
    JOIN app.settlement s ON s.receivable_id = r.id
   WHERE r.deleted_at IS NULL AND r.state = 'liquidado'
   GROUP BY r.organization_id, r.contract_id, r.competence
)
SELECT
  a1.organization_id, a1.contract_id, c.code AS contract_code,
  a3.atraso_medio AS atraso_t2, a2.atraso_medio AS atraso_t1, a1.atraso_medio AS atraso_t0,
  (a1.atraso_medio > a2.atraso_medio AND a2.atraso_medio > a3.atraso_medio
   AND a1.atraso_medio > 0)                       AS deteriorando,
  -- "ainda sem inadimplência": nenhum título vencido em aberto agora.
  NOT EXISTS (
    SELECT 1 FROM app.receivable r
     WHERE r.contract_id = a1.contract_id AND r.state IN ('emitido','parcial')
       AND r.due_date < CURRENT_DATE)             AS sem_inadimplencia_atual
FROM atrasos a1
JOIN atrasos a2 ON a2.contract_id = a1.contract_id AND a2.rn = 2
JOIN atrasos a3 ON a3.contract_id = a1.contract_id AND a3.rn = 3
JOIN app.contract c ON c.id = a1.contract_id
WHERE a1.rn = 1;

-- ---------------------------------------------------------------------------
-- vw_conciliacao_status e vw_fatura_cartao (Aceite 5)
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_conciliacao_status AS
SELECT
  it.organization_id,
  date_trunc('month', it.posted_on)::date AS competence,
  it.state,
  COUNT(*)                                AS transacoes,
  SUM(it.amount_cents)                    AS total_cents,
  COUNT(*) FILTER (WHERE it.state = 'orfao' AND it.posted_on < CURRENT_DATE - 15)
                                          AS orfaos_15_mais
FROM app.imported_transaction it
GROUP BY it.organization_id, date_trunc('month', it.posted_on), it.state;

CREATE VIEW semantic.vw_fatura_cartao AS
SELECT
  ci.organization_id, ci.id AS card_invoice_id, cc.issuer, cc.last4,
  ci.competence, ci.closing_date, ci.due_date, ci.state,
  ci.total_cents,
  COALESCE(SUM(ct.amount_cents) FILTER (WHERE ct.chart_account_id IS NOT NULL), 0)
                                          AS classificado_cents,
  ci.total_cents
    - COALESCE(SUM(ct.amount_cents) FILTER (WHERE ct.chart_account_id IS NOT NULL), 0)
                                          AS diferenca_cents,
  COUNT(ct.id)                            AS transacoes,
  COUNT(ct.id) FILTER (WHERE ct.chart_account_id IS NULL) AS nao_classificadas
FROM app.card_invoice ci
JOIN app.credit_card cc     ON cc.id = ci.credit_card_id
LEFT JOIN app.card_transaction ct ON ct.card_invoice_id = ci.id
GROUP BY ci.organization_id, ci.id, cc.issuer, cc.last4, ci.competence,
         ci.closing_date, ci.due_date, ci.state, ci.total_cents;

-- ---------------------------------------------------------------------------
-- vw_pendencias — a fila da tela inicial (§8.5).
-- ---------------------------------------------------------------------------
CREATE VIEW semantic.vw_pendencias AS
SELECT
  p.organization_id, p.id AS pendencia_id, p.monitor_key, p.severity,
  p.subject_type, p.subject_id, p.summary, p.due_date, p.suggested_action,
  p.state, p.draft_id, p.assigned_to, u.display_name AS assigned_name,
  p.first_seen_at, p.last_seen_at,
  CASE WHEN p.due_date IS NOT NULL THEN p.due_date - CURRENT_DATE END AS dias_para_prazo
FROM app.pendencia p
LEFT JOIN app.app_user u ON u.id = p.assigned_to
WHERE p.state IN ('aberta','em_andamento');

-- Campos bloqueantes aguardando verificação — fila documental da tela inicial.
CREATE VIEW semantic.vw_campos_pendentes AS
SELECT
  fv.organization_id, fv.entity, fv.entity_id, fv.field_key, fc.label,
  fv.criticality, fv.source, fv.confidence, fv.document_id, fv.page,
  c.code AS contract_code
FROM app.field_value fv
LEFT JOIN app.field_catalog fc ON fc.entity = fv.entity AND fc.field_key = fv.field_key
LEFT JOIN app.contract c ON fv.entity = 'contract' AND c.id = fv.entity_id
WHERE fv.verified_at IS NULL AND fv.source IN ('extracted','imported','default');

INSERT INTO semantic.dictionary (view_name, column_name, description, data_type, grain) VALUES
 ('vw_repasse','net_cents','Líquido a repassar ao beneficiário na competência','bigint','repasse'),
 ('vw_repasse','taxa_admin_cents','Taxa de administração deduzida na cascata','bigint','repasse'),
 ('vw_dre_gerencial','amount_cents','Saldo da conta na competência, sinal já ajustado pela natureza','bigint','entidade×competência×conta'),
 ('vw_orcado_realizado','desvio_pct','Realizado ÷ orçado − 1','numeric','conta×competência'),
 ('vw_carrego_vago','carrego_mensal_cents','Encargos mensais de responsabilidade do locador em unidade vaga','bigint','unidade'),
 ('vw_walt','walt_anos','Prazo médio remanescente ponderado por receita, em anos','numeric','organização'),
 ('vw_janelas_legais','janela_art51','Contrato não residencial entre 12 e 6 meses do término (art. 51 Lei 8.245/91)','boolean','contrato'),
 ('vw_janelas_legais','trienio_art19','Três anos desde o início ou último reajuste (art. 19)','boolean','contrato'),
 ('vw_garantias_expirando','dias_para_vencer','Dias até o fim da vigência da garantia','integer','garantia'),
 ('vw_concentracao_locatario','participacao','Receita do locatário ÷ receita total da organização','numeric','locatário'),
 ('vw_deterioracao_pagamento','deteriorando','Atraso médio crescente em três competências consecutivas','boolean','contrato'),
 ('vw_conciliacao_status','orfaos_15_mais','Transações órfãs há mais de 15 dias','bigint','competência×estado'),
 ('vw_fatura_cartao','diferenca_cents','Total da fatura menos o total classificado; a fatura só fecha com zero','bigint','fatura'),
 ('vw_pendencias','dias_para_prazo','Dias até o prazo da pendência','integer','pendência'),
 ('vw_campos_pendentes','criticality','Criticidade do campo aguardando verificação','text','campo');

GRANT SELECT ON ALL TABLES IN SCHEMA semantic TO app_ro_semantic, app_rw;

-- ---------------------------------------------------------------------------
-- Catálogo de monitores (§7.5). Cada regra é uma CONSULTA determinística sobre
-- a camada semântica — nenhum modelo participa da detecção.
-- ---------------------------------------------------------------------------
INSERT INTO app.monitor_rule
  (organization_id, key, title, description, legal_basis, severity, query_sql,
   suggested_action, draft_template_key)
VALUES
 (NULL, 'janela_renovatoria_art51',
  'Janela renovatória do art. 51',
  'Contrato não residencial entre 12 e 6 meses do término. A perda do prazo extingue o direito à ação renovatória.',
  'Lei 8.245/91, art. 51 e 51 §5º', 'critica',
  $q$SELECT 'contract' AS subject_type, contract_id AS subject_id,
            'Contrato ' || contract_code || ' na janela do art. 51 — término em ' || termino AS summary,
            (termino - 180) AS due_date,
            jsonb_build_object('contract_code', contract_code, 'termino', termino,
                               'dias_para_termino', dias_para_termino) AS detail
       FROM semantic.vw_janelas_legais WHERE janela_art51$q$,
  'Notificar o locatário e avaliar a propositura da renovatória antes do fim da janela.',
  'notificacao_renovatoria'),

 (NULL, 'revisional_art19',
  'Candidato à ação revisional',
  'Vigência de três anos e aluguel 15% ou mais abaixo do mercado.',
  'Lei 8.245/91, art. 19', 'atencao',
  $q$SELECT 'contract', contract_id,
            'Contrato ' || contract_code || ' com MTM gap de ' ||
              round(mtm_gap * 100, 1) || '% após três anos',
            NULL::date,
            jsonb_build_object('contract_code', contract_code, 'mtm_gap', mtm_gap,
                               'market_rent_cents', market_rent_cents)
       FROM semantic.vw_janelas_legais
      WHERE trienio_art19 AND mtm_gap IS NOT NULL AND mtm_gap <= -0.15$q$,
  'Apresentar comparativo de mercado e minuta de proposta de revisão.',
  'proposta_revisao'),

 (NULL, 'indice_ausente',
  'Índice de reajuste não publicado',
  'Aniversário contratual em cinco dias ou menos sem a publicação completa do índice na janela de acumulação.',
  'Lei 10.192/2001, art. 28', 'critica',
  $q$SELECT 'contract', contract_id,
            'Reajuste de ' || contract_code || ' bloqueado: ' ||
              publicacoes_disponiveis || ' de ' || publicacoes_exigidas || ' publicações',
            proxima_data,
            jsonb_build_object('contract_code', contract_code, 'index_code', index_code,
                               'disponiveis', publicacoes_disponiveis,
                               'exigidas', publicacoes_exigidas)
       FROM semantic.vw_reajustes_previstos
      WHERE dias_ate_aniversario <= 5 AND publicacoes_disponiveis < publicacoes_exigidas$q$,
  'Bloquear o reajuste, notificar e avaliar defasagem alternativa prevista em cláusula.',
  NULL),

 (NULL, 'garantia_expirando',
  'Garantia expirando',
  'Seguro-fiança, fiança ou caução vencendo em 60 dias ou menos.',
  'Lei 8.245/91, art. 37 e 40', 'atencao',
  $q$SELECT 'contract', contract_id,
            'Garantia (' || kind || ') do contrato ' || contract_code || ' vence em ' || vence_em,
            vence_em,
            jsonb_build_object('contract_code', contract_code, 'kind', kind,
                               'dias_para_vencer', dias_para_vencer)
       FROM semantic.vw_garantias_expirando
      WHERE dias_para_vencer BETWEEN 0 AND 60$q$,
  'Solicitar renovação da garantia e bloquear renovação contratual até a substituição.',
  'solicitacao_garantia'),

 (NULL, 'deterioracao_pagamento',
  'Deterioração do padrão de pagamento',
  'Atraso médio crescente em três competências consecutivas, ainda sem inadimplência configurada.',
  NULL, 'atencao',
  $q$SELECT 'contract', contract_id,
            'Atraso médio crescente em ' || contract_code || ': ' ||
              atraso_t2 || ' → ' || atraso_t1 || ' → ' || atraso_t0 || ' dias',
            NULL::date,
            jsonb_build_object('contract_code', contract_code, 't0', atraso_t0,
                               't1', atraso_t1, 't2', atraso_t2)
       FROM semantic.vw_deterioracao_pagamento
      WHERE deteriorando AND sem_inadimplencia_atual$q$,
  'Contato preventivo e revisão do perfil de risco antes de configurar inadimplência.',
  'contato_preventivo'),

 (NULL, 'concentracao_locatario',
  'Concentração de receita em um locatário',
  'Locatário único responde por mais de 20% da receita contratada.',
  NULL, 'atencao',
  $q$SELECT 'party', party_id,
            tenant_name || ' concentra ' || round(participacao * 100, 1) || '% da receita',
            NULL::date,
            jsonb_build_object('tenant_name', tenant_name, 'participacao', participacao,
                               'receita_cents', receita_cents)
       FROM semantic.vw_concentracao_locatario WHERE participacao > 0.20$q$,
  'Levar o risco de concentração ao comitê e avaliar diversificação da carteira.',
  NULL),

 (NULL, 'documento_vencido',
  'Documento obrigatório vencido ou ausente',
  'Certidão, habite-se, apólice ou matrícula exigida, vencida ou não anexada.',
  NULL, 'atencao',
  $q$SELECT entity, entity_id,
            'Documento ' || document_type || ' ' ||
              CASE WHEN ausente THEN 'ausente' ELSE 'vencido em ' || valid_until END,
            COALESCE(valid_until, due_date),
            jsonb_build_object('document_type', document_type, 'ausente', ausente,
                               'responsavel', responsible_name)
       FROM semantic.vw_documentos_vencidos WHERE ausente OR vencido$q$,
  'Encaminhar à fila documental com responsável e prazo.',
  NULL),

 (NULL, 'transacao_orfa',
  'Transação bancária órfã',
  'Movimento importado sem conciliação há mais de quinze dias.',
  NULL, 'atencao',
  $q$SELECT 'imported_transaction', id,
            'Transação de ' || to_char(posted_on, 'DD/MM/YYYY') || ' sem conciliação: ' ||
              descriptor_clean,
            posted_on + 15,
            jsonb_build_object('amount_cents', amount_cents, 'descriptor', descriptor_clean)
       FROM app.imported_transaction
      WHERE state = 'orfao' AND posted_on < CURRENT_DATE - 15$q$,
  'Tratar na fila de conciliação: vincular, criar lançamento ou marcar como ignorada.',
  NULL),

 (NULL, 'campo_blocking_pendente',
  'Campo bloqueante aguardando verificação',
  'Campo de criticidade bloqueante extraído e ainda não verificado por pessoa.',
  NULL, 'critica',
  $q$SELECT entity, entity_id,
            'Campo ' || COALESCE(label, field_key) || ' de ' ||
              COALESCE(contract_code, entity_id::text) || ' aguarda verificação',
            NULL::date,
            jsonb_build_object('field_key', field_key, 'confidence', confidence,
                               'document_id', document_id, 'page', page)
       FROM semantic.vw_campos_pendentes WHERE criticality = 'blocking'$q$,
  'Abrir o revisor documental e verificar o campo — a transição para vigente está bloqueada.',
  NULL),

 (NULL, 'vago_custoso',
  'Imóvel vago com carrego elevado',
  'Unidade vaga há mais de 90 dias com custo de carrego relevante.',
  NULL, 'info',
  $q$SELECT 'property_unit', property_unit_id,
            'Unidade ' || property_code || ' · ' || unit_code || ' vaga há ' || dias_vago ||
              ' dias, carrego mensal de ' || (carrego_mensal_cents / 100.0) || ' reais',
            NULL::date,
            jsonb_build_object('dias_vago', dias_vago,
                               'carrego_mensal_cents', carrego_mensal_cents)
       FROM semantic.vw_carrego_vago
      WHERE dias_vago > 90 AND carrego_mensal_cents > 0$q$,
  'Revisar o preço pedido com comparativo de mercado.',
  NULL),

 (NULL, 'fatura_cartao_aberta',
  'Fatura de cartão com diferença',
  'Fatura fechada pelo emissor com transações não classificadas — não fecha com diferença zero.',
  NULL, 'atencao',
  $q$SELECT 'card_invoice', card_invoice_id,
            'Fatura ' || issuer || ' ****' || last4 || ' de ' || competence ||
              ' com ' || nao_classificadas || ' transações não classificadas',
            due_date,
            jsonb_build_object('diferenca_cents', diferenca_cents,
                               'nao_classificadas', nao_classificadas)
       FROM semantic.vw_fatura_cartao
      WHERE state IN ('aberta','em_classificacao') AND diferenca_cents <> 0$q$,
  'Classificar as transações restantes; a fatura só fecha com diferença zero.',
  NULL);
