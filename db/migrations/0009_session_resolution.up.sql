-- 0009 · Resolução de sessão.
-- Referências: CLAUDE.md §3.1 (sessão server-side opaca), §3.3.7 · ADR-0003.
--
-- Problema: a RLS exige contexto de organização, mas é a própria sessão que
-- PRODUZ esse contexto. Sem tratamento, o login seria impossível ou exigiria
-- uma brecha na política — que é como isolamento multi-tenant costuma vazar.
--
-- Solução: uma única função `SECURITY DEFINER`, de superfície mínima, que
-- recebe o hash do token e devolve no máximo uma linha. Ela não permite
-- enumeração (é preciso já possuir o token) e é o ÚNICO caminho de leitura de
-- sessão sem contexto. `app_rw` continua sem qualquer política que lhe permita
-- ler `app.session` diretamente sem organização definida.

-- As três tabelas do caminho de autenticação saem de FORCE para que o DONO —
-- e portanto as funções SECURITY DEFINER abaixo — consiga lê-las antes de haver
-- contexto. Isso NÃO afeta `app_rw`, o role que a aplicação usa: para ele a
-- política de isolamento continua integralmente em vigor, e a suíte de
-- segurança (§12.7) verifica que `SELECT` direto sem contexto devolve vazio.
-- A superfície exposta é exatamente duas funções de assinatura estreita.
ALTER TABLE app.session      NO FORCE ROW LEVEL SECURITY;
ALTER TABLE app.app_user     NO FORCE ROW LEVEL SECURITY;
ALTER TABLE app.organization NO FORCE ROW LEVEL SECURITY;

CREATE FUNCTION app.resolve_session(p_token_hash bytea)
RETURNS TABLE (
  session_id       uuid,
  organization_id  uuid,
  user_id          uuid,
  mfa_satisfied    boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
  SELECT s.id, s.organization_id, s.user_id, s.mfa_satisfied
    FROM app.session s
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
   LIMIT 1
$$;

REVOKE ALL ON FUNCTION app.resolve_session(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_session(bytea) TO app_rw;

-- Emissão de sessão também precisa ocorrer antes de haver contexto. Mesma
-- disciplina: função estreita, sem SELECT livre.
CREATE FUNCTION app.issue_session(
  p_user_id     uuid,
  p_token_hash  bytea,
  p_expires_at  timestamptz,
  p_mfa         boolean,
  p_ip          inet DEFAULT NULL,
  p_user_agent  text DEFAULT NULL
)
RETURNS TABLE (session_id uuid, organization_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE v_org uuid; v_id uuid;
BEGIN
  SELECT u.organization_id INTO v_org
    FROM app.app_user u
   WHERE u.id = p_user_id AND u.status = 'active' AND u.deleted_at IS NULL;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'usuário inexistente ou inativo' USING ERRCODE = 'invalid_authorization_specification';
  END IF;

  INSERT INTO app.session
    (organization_id, user_id, token_hash, mfa_satisfied, ip, user_agent, expires_at, created_by)
  VALUES (v_org, p_user_id, p_token_hash, p_mfa, p_ip, p_user_agent, p_expires_at, p_user_id)
  RETURNING id INTO v_id;

  RETURN QUERY SELECT v_id, v_org;
END;
$$;

REVOKE ALL ON FUNCTION app.issue_session(uuid, bytea, timestamptz, boolean, inet, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.issue_session(uuid, bytea, timestamptz, boolean, inet, text) TO app_rw;
