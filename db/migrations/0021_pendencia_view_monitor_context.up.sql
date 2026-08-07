-- ---------------------------------------------------------------------------
-- 0021 · A fila de pendências carrega o CONTEXTO do monitor que a produziu.
--
-- `vw_pendencias` expunha o `monitor_key` e nada mais sobre a regra. A tela
-- inicial (§8.5) agrupa a fila POR NATUREZA, e sem o título e a base legal o
-- agrupamento fica anônimo: o operador vê "3 itens de atenção" sem saber se
-- são garantias vencendo ou risco de concentração.
--
-- Pior: a base legal é justamente o que transforma o alerta em ação. "Contrato
-- na janela do art. 51" e "contrato terminando" descrevem o mesmo fato, mas só
-- o primeiro comunica que perder o prazo EXTINGUE o direito à renovatória.
--
-- Também sobem `detail` e `draft_template_key`: o primeiro é o que a tela usa
-- para explicar o porquê sem uma segunda consulta, e o segundo é o que habilita
-- o botão de minuta na própria fila, sem tirar o operador dela (§8.5).
-- ---------------------------------------------------------------------------

DROP VIEW semantic.vw_pendencias;

CREATE VIEW semantic.vw_pendencias AS
SELECT
  p.organization_id, p.id AS pendencia_id, p.id,
  p.monitor_key, p.severity,
  mr.title       AS monitor_title,
  mr.description AS monitor_description,
  mr.legal_basis,
  mr.draft_template_key,
  p.subject_type, p.subject_id, p.summary, p.detail, p.due_date, p.suggested_action,
  p.state, p.draft_id, p.assigned_to, u.display_name AS assigned_name,
  p.first_seen_at, p.last_seen_at,
  CASE WHEN p.due_date IS NOT NULL THEN p.due_date - CURRENT_DATE END AS dias_para_prazo
FROM app.pendencia p
LEFT JOIN app.app_user u ON u.id = p.assigned_to
-- A regra global (organization_id NULL) e a específica da organização são
-- desempatadas em favor da específica.
LEFT JOIN LATERAL (
  SELECT r.title, r.description, r.legal_basis, r.draft_template_key
    FROM app.monitor_rule r
   WHERE r.key = p.monitor_key
   ORDER BY r.organization_id NULLS LAST
   LIMIT 1
) mr ON true
WHERE p.state IN ('aberta','em_andamento');

-- Recriar a view DERRUBA seus grants. Ambos os papéis leem a camada
-- semântica: `app_rw` para servir a tela, `app_ro_semantic` para o copiloto.
GRANT SELECT ON semantic.vw_pendencias TO app_ro_semantic, app_rw;
