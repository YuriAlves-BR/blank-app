-- ---------------------------------------------------------------------------
-- 0017 · Aliases explícitos nas consultas dos monitores.
--
-- O contrato entre `monitor_rule.query_sql` e o motor de avaliação (§7.5) é
-- POSICIONAL na aparência e NOMINAL na prática: o motor lê `subject_type`,
-- `subject_id`, `summary`, `due_date` e `detail` pelo nome da coluna. Em 0015
-- apenas a primeira regra nomeou suas colunas; as demais projetavam expressões
-- nuas, que o PostgreSQL batiza de `?column?`. O resultado era um monitor que
-- casava linhas e falhava ao gravar a pendência.
--
-- Aqui as dez regras restantes ganham aliases. A verificação do contrato fica
-- no motor (`evaluateMonitors`), que inspeciona a descrição das colunas do
-- resultado antes de ler a primeira linha — assim uma regra mal projetada é
-- denunciada mesmo quando não casa nenhuma linha, que é justamente o estado em
-- que o defeito passaria despercebido até o dia em que o alerta importasse.
-- ---------------------------------------------------------------------------

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'contract' AS subject_type, contract_id AS subject_id,
         'Contrato ' || contract_code || ' com MTM gap de ' ||
           round(mtm_gap * 100, 1) || '% após três anos' AS summary,
         NULL::date AS due_date,
         jsonb_build_object('contract_code', contract_code, 'mtm_gap', mtm_gap,
                            'market_rent_cents', market_rent_cents) AS detail
    FROM semantic.vw_janelas_legais
   WHERE trienio_art19 AND mtm_gap IS NOT NULL AND mtm_gap <= -0.15
$q$ WHERE key = 'revisional_art19';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'contract' AS subject_type, contract_id AS subject_id,
         'Reajuste de ' || contract_code || ' bloqueado: ' ||
           publicacoes_disponiveis || ' de ' || publicacoes_exigidas ||
           ' publicações' AS summary,
         proxima_data AS due_date,
         jsonb_build_object('contract_code', contract_code, 'index_code', index_code,
                            'disponiveis', publicacoes_disponiveis,
                            'exigidas', publicacoes_exigidas) AS detail
    FROM semantic.vw_reajustes_previstos
   WHERE dias_ate_aniversario <= 5 AND publicacoes_disponiveis < publicacoes_exigidas
$q$ WHERE key = 'indice_ausente';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'contract' AS subject_type, contract_id AS subject_id,
         'Garantia (' || kind || ') do contrato ' || contract_code ||
           ' vence em ' || vence_em AS summary,
         vence_em AS due_date,
         jsonb_build_object('contract_code', contract_code, 'kind', kind,
                            'dias_para_vencer', dias_para_vencer) AS detail
    FROM semantic.vw_garantias_expirando
   WHERE dias_para_vencer BETWEEN 0 AND 60
$q$ WHERE key = 'garantia_expirando';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'contract' AS subject_type, contract_id AS subject_id,
         'Atraso médio crescente em ' || contract_code || ': ' ||
           atraso_t2 || ' → ' || atraso_t1 || ' → ' || atraso_t0 || ' dias' AS summary,
         NULL::date AS due_date,
         jsonb_build_object('contract_code', contract_code, 't0', atraso_t0,
                            't1', atraso_t1, 't2', atraso_t2) AS detail
    FROM semantic.vw_deterioracao_pagamento
   WHERE deteriorando AND sem_inadimplencia_atual
$q$ WHERE key = 'deterioracao_pagamento';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'party' AS subject_type, party_id AS subject_id,
         tenant_name || ' concentra ' || round(participacao * 100, 1) ||
           '% da receita' AS summary,
         NULL::date AS due_date,
         jsonb_build_object('tenant_name', tenant_name, 'participacao', participacao,
                            'receita_cents', receita_cents) AS detail
    FROM semantic.vw_concentracao_locatario WHERE participacao > 0.20
$q$ WHERE key = 'concentracao_locatario';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT entity AS subject_type, entity_id AS subject_id,
         'Documento ' || document_type || ' ' ||
           CASE WHEN ausente THEN 'ausente' ELSE 'vencido em ' || valid_until END AS summary,
         COALESCE(valid_until, due_date) AS due_date,
         jsonb_build_object('document_type', document_type, 'ausente', ausente,
                            'responsavel', responsible_name) AS detail
    FROM semantic.vw_documentos_vencidos WHERE ausente OR vencido
$q$ WHERE key = 'documento_vencido';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'imported_transaction' AS subject_type, id AS subject_id,
         'Transação de ' || to_char(posted_on, 'DD/MM/YYYY') ||
           ' sem conciliação: ' || descriptor_clean AS summary,
         posted_on + 15 AS due_date,
         jsonb_build_object('amount_cents', amount_cents,
                            'descriptor', descriptor_clean) AS detail
    FROM app.imported_transaction
   WHERE state = 'orfao' AND posted_on < CURRENT_DATE - 15
$q$ WHERE key = 'transacao_orfa';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT entity AS subject_type, entity_id AS subject_id,
         'Campo ' || COALESCE(label, field_key) || ' de ' ||
           COALESCE(contract_code, entity_id::text) || ' aguarda verificação' AS summary,
         NULL::date AS due_date,
         jsonb_build_object('field_key', field_key, 'confidence', confidence,
                            'document_id', document_id, 'page', page) AS detail
    FROM semantic.vw_campos_pendentes WHERE criticality = 'blocking'
$q$ WHERE key = 'campo_blocking_pendente';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'property_unit' AS subject_type, property_unit_id AS subject_id,
         'Unidade ' || property_code || ' · ' || unit_code || ' vaga há ' ||
           dias_vago || ' dias, carrego mensal de ' ||
           (carrego_mensal_cents / 100.0) || ' reais' AS summary,
         NULL::date AS due_date,
         jsonb_build_object('dias_vago', dias_vago,
                            'carrego_mensal_cents', carrego_mensal_cents) AS detail
    FROM semantic.vw_carrego_vago
   WHERE dias_vago > 90 AND carrego_mensal_cents > 0
$q$ WHERE key = 'vago_custoso';

UPDATE app.monitor_rule SET query_sql = $q$
  SELECT 'card_invoice' AS subject_type, card_invoice_id AS subject_id,
         'Fatura ' || issuer || ' ****' || last4 || ' de ' || competence ||
           ' com ' || nao_classificadas || ' transações não classificadas' AS summary,
         due_date AS due_date,
         jsonb_build_object('diferenca_cents', diferenca_cents,
                            'nao_classificadas', nao_classificadas) AS detail
    FROM semantic.vw_fatura_cartao
   WHERE state IN ('aberta','em_classificacao') AND diferenca_cents <> 0
$q$ WHERE key = 'fatura_cartao_aberta';
