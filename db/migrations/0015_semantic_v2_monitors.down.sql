DELETE FROM app.monitor_rule WHERE organization_id IS NULL;
DELETE FROM semantic.dictionary WHERE view_name NOT IN
  ('vw_rent_roll','vw_vacancia','vw_reajustes_previstos','vw_inadimplencia_aging','vw_carteira_por_beneficiario');
DELETE FROM semantic.model_version WHERE version = '1.1.0';
DROP VIEW IF EXISTS semantic.vw_campos_pendentes;
DROP VIEW IF EXISTS semantic.vw_pendencias;
DROP VIEW IF EXISTS semantic.vw_fatura_cartao;
DROP VIEW IF EXISTS semantic.vw_conciliacao_status;
DROP VIEW IF EXISTS semantic.vw_deterioracao_pagamento;
DROP VIEW IF EXISTS semantic.vw_concentracao_locatario;
DROP VIEW IF EXISTS semantic.vw_documentos_vencidos;
DROP VIEW IF EXISTS semantic.vw_garantias_expirando;
DROP VIEW IF EXISTS semantic.vw_janelas_legais;
DROP VIEW IF EXISTS semantic.vw_walt;
DROP VIEW IF EXISTS semantic.vw_carrego_vago;
DROP VIEW IF EXISTS semantic.vw_orcado_realizado;
DROP VIEW IF EXISTS semantic.vw_dre_gerencial;
DROP VIEW IF EXISTS semantic.vw_repasse;
