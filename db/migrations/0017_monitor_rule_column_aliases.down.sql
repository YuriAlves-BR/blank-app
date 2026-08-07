-- Reversão de 0017: restaura o texto original das consultas dos monitores.
-- O estado anterior é defeituoso por construção (projeção sem aliases), e é
-- exatamente por isso que ele precisa ser restaurável: uma migration que não
-- volta ao estado anterior não é reversível, ainda que o anterior fosse pior.

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'contract', contract_id,
            'Contrato ' || contract_code || ' com MTM gap de ' ||
              round(mtm_gap * 100, 1) || '% após três anos',
            NULL::date,
            jsonb_build_object('contract_code', contract_code, 'mtm_gap', mtm_gap,
                               'market_rent_cents', market_rent_cents)
       FROM semantic.vw_janelas_legais
      WHERE trienio_art19 AND mtm_gap IS NOT NULL AND mtm_gap <= -0.15$q$ WHERE key = 'revisional_art19';

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'contract', contract_id,
            'Reajuste de ' || contract_code || ' bloqueado: ' ||
              publicacoes_disponiveis || ' de ' || publicacoes_exigidas || ' publicações',
            proxima_data,
            jsonb_build_object('contract_code', contract_code, 'index_code', index_code,
                               'disponiveis', publicacoes_disponiveis,
                               'exigidas', publicacoes_exigidas)
       FROM semantic.vw_reajustes_previstos
      WHERE dias_ate_aniversario <= 5 AND publicacoes_disponiveis < publicacoes_exigidas$q$ WHERE key = 'indice_ausente';

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'contract', contract_id,
            'Garantia (' || kind || ') do contrato ' || contract_code || ' vence em ' || vence_em,
            vence_em,
            jsonb_build_object('contract_code', contract_code, 'kind', kind,
                               'dias_para_vencer', dias_para_vencer)
       FROM semantic.vw_garantias_expirando
      WHERE dias_para_vencer BETWEEN 0 AND 60$q$ WHERE key = 'garantia_expirando';

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'contract', contract_id,
            'Atraso médio crescente em ' || contract_code || ': ' ||
              atraso_t2 || ' → ' || atraso_t1 || ' → ' || atraso_t0 || ' dias',
            NULL::date,
            jsonb_build_object('contract_code', contract_code, 't0', atraso_t0,
                               't1', atraso_t1, 't2', atraso_t2)
       FROM semantic.vw_deterioracao_pagamento
      WHERE deteriorando AND sem_inadimplencia_atual$q$ WHERE key = 'deterioracao_pagamento';

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'party', party_id,
            tenant_name || ' concentra ' || round(participacao * 100, 1) || '% da receita',
            NULL::date,
            jsonb_build_object('tenant_name', tenant_name, 'participacao', participacao,
                               'receita_cents', receita_cents)
       FROM semantic.vw_concentracao_locatario WHERE participacao > 0.20$q$ WHERE key = 'concentracao_locatario';

UPDATE app.monitor_rule SET query_sql = $q$SELECT entity, entity_id,
            'Documento ' || document_type || ' ' ||
              CASE WHEN ausente THEN 'ausente' ELSE 'vencido em ' || valid_until END,
            COALESCE(valid_until, due_date),
            jsonb_build_object('document_type', document_type, 'ausente', ausente,
                               'responsavel', responsible_name)
       FROM semantic.vw_documentos_vencidos WHERE ausente OR vencido$q$ WHERE key = 'documento_vencido';

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'imported_transaction', id,
            'Transação de ' || to_char(posted_on, 'DD/MM/YYYY') || ' sem conciliação: ' ||
              descriptor_clean,
            posted_on + 15,
            jsonb_build_object('amount_cents', amount_cents, 'descriptor', descriptor_clean)
       FROM app.imported_transaction
      WHERE state = 'orfao' AND posted_on < CURRENT_DATE - 15$q$ WHERE key = 'transacao_orfa';

UPDATE app.monitor_rule SET query_sql = $q$SELECT entity, entity_id,
            'Campo ' || COALESCE(label, field_key) || ' de ' ||
              COALESCE(contract_code, entity_id::text) || ' aguarda verificação',
            NULL::date,
            jsonb_build_object('field_key', field_key, 'confidence', confidence,
                               'document_id', document_id, 'page', page)
       FROM semantic.vw_campos_pendentes WHERE criticality = 'blocking'$q$ WHERE key = 'campo_blocking_pendente';

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'property_unit', property_unit_id,
            'Unidade ' || property_code || ' · ' || unit_code || ' vaga há ' || dias_vago ||
              ' dias, carrego mensal de ' || (carrego_mensal_cents / 100.0) || ' reais',
            NULL::date,
            jsonb_build_object('dias_vago', dias_vago,
                               'carrego_mensal_cents', carrego_mensal_cents)
       FROM semantic.vw_carrego_vago
      WHERE dias_vago > 90 AND carrego_mensal_cents > 0$q$ WHERE key = 'vago_custoso';

UPDATE app.monitor_rule SET query_sql = $q$SELECT 'card_invoice', card_invoice_id,
            'Fatura ' || issuer || ' ****' || last4 || ' de ' || competence ||
              ' com ' || nao_classificadas || ' transações não classificadas',
            due_date,
            jsonb_build_object('diferenca_cents', diferenca_cents,
                               'nao_classificadas', nao_classificadas)
       FROM semantic.vw_fatura_cartao
      WHERE state IN ('aberta','em_classificacao') AND diferenca_cents <> 0$q$ WHERE key = 'fatura_cartao_aberta';
