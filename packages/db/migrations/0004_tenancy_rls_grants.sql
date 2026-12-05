-- Etapa 1 — isolamento por organização, contexto de usuário e privilégios mínimos.
-- Regras de RLS só comparam organização/usuário do contexto; nenhuma consulta
-- memberships a partir de memberships (sem recursão). Papéis e permissões de
-- membro ficam na aplicação (ADR-004: duas barreiras).

-- Usuário da transação (definido por withTenant/withUser/withMember). Sem fallback.
CREATE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v text := current_setting('app.user_id', true);
BEGIN
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'RETORNA_USER_CONTEXT_MISSING'
      USING HINT = 'Use withUser() ou withMember() para definir o usuário da transação.';
  END IF;
  RETURN v::uuid;
END;
$$;
--> statement-breakpoint
-- Leitura de memberships: a própria organização do contexto OU as memberships do
-- próprio usuário (para listar as organizações dele). Sem nenhum contexto: erro.
CREATE FUNCTION app.membership_visible(p_organization_id uuid, p_user_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_org text := current_setting('app.organization_id', true);
  v_usr text := current_setting('app.user_id', true);
BEGIN
  IF coalesce(v_org, '') = '' AND coalesce(v_usr, '') = '' THEN
    RAISE EXCEPTION 'RETORNA_TENANT_CONTEXT_MISSING';
  END IF;
  RETURN (coalesce(v_org, '') <> '' AND p_organization_id = v_org::uuid)
      OR (coalesce(v_usr, '') <> '' AND p_user_id = v_usr::uuid);
END;
$$;
--> statement-breakpoint
-- Leitura de organizations: a do contexto OU aquelas em que o usuário do contexto
-- tem membership (consulta memberships, que não consulta organizations).
CREATE FUNCTION app.organization_visible(p_organization_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_org text := current_setting('app.organization_id', true);
  v_usr text := current_setting('app.user_id', true);
BEGIN
  IF coalesce(v_org, '') = '' AND coalesce(v_usr, '') = '' THEN
    RAISE EXCEPTION 'RETORNA_TENANT_CONTEXT_MISSING';
  END IF;
  IF coalesce(v_org, '') <> '' AND p_organization_id = v_org::uuid THEN
    RETURN true;
  END IF;
  RETURN coalesce(v_usr, '') <> '' AND EXISTS (
    SELECT 1 FROM app.memberships m
    WHERE m.organization_id = p_organization_id AND m.user_id = v_usr::uuid
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.current_user_id(), app.membership_visible(uuid, uuid), app.organization_visible(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.current_user_id(), app.membership_visible(uuid, uuid), app.organization_visible(uuid) TO retorna_app, retorna_worker;
--> statement-breakpoint

-- RLS habilitado e forçado em todas as tabelas novas (teste-guarda da Etapa 0).
ALTER TABLE app.organizations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.organizations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.memberships ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.memberships FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.invitations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.invitations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.audit_log ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.audit_log FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- organizations
CREATE POLICY organizations_select ON app.organizations FOR SELECT
  USING (app.organization_visible(id));
--> statement-breakpoint
CREATE POLICY organizations_insert ON app.organizations FOR INSERT
  WITH CHECK (id = app.current_organization_id() AND created_by = app.current_user_id());
--> statement-breakpoint
CREATE POLICY organizations_update ON app.organizations FOR UPDATE
  USING (id = app.current_organization_id())
  WITH CHECK (id = app.current_organization_id());
--> statement-breakpoint

-- memberships
CREATE POLICY memberships_select ON app.memberships FOR SELECT
  USING (app.membership_visible(organization_id, user_id));
--> statement-breakpoint
CREATE POLICY memberships_insert ON app.memberships FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY memberships_update ON app.memberships FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY memberships_delete ON app.memberships FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint

-- invitations
CREATE POLICY invitations_all ON app.invitations FOR ALL
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint

-- audit_log: leitura e inserção na organização do contexto. O ator não pode ser
-- forjado: 'user' exige o usuário da transação; 'system' só pelo worker.
CREATE POLICY audit_log_select ON app.audit_log FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY audit_log_insert ON app.audit_log FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND (
      (actor_type = 'user' AND actor_id = app.current_user_id())
      OR (actor_type = 'system' AND current_user = 'retorna_worker')
    )
  );
--> statement-breakpoint

-- Privilégios mínimos: substitui os defaults amplos do schema app para estas tabelas.
REVOKE ALL ON app.organizations, app.memberships, app.invitations, app.audit_log FROM retorna_app, retorna_worker;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON app.organizations TO retorna_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON app.memberships TO retorna_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON app.invitations TO retorna_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON app.audit_log TO retorna_app, retorna_worker;
--> statement-breakpoint
GRANT SELECT ON app.organizations TO retorna_worker;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE app.audit_log_id_seq TO retorna_app, retorna_worker;
