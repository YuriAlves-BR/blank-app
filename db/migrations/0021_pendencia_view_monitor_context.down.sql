DROP VIEW semantic.vw_pendencias;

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

GRANT SELECT ON semantic.vw_pendencias TO app_ro_semantic, app_rw;
