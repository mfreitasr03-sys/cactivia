-- Validação de FKs novas que referenciam tabelas com RLS forçada: o Postgres avalia as
-- políticas, que exigem contexto de organização. Contexto neutro só nesta transação (o
-- papel de migração não tem BYPASSRLS); as tabelas referenciadoras são novas e vazias.
SELECT set_config('app.organization_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
-- Etapa 2, PR 2.3 — RLS, políticas, privilégios mínimos e FK com SET NULL por coluna.
-- Escrita à mão. Tabelas imutáveis: só políticas de SELECT e INSERT; nenhum UPDATE/DELETE.
-- O Drizzle não expressa `ON DELETE SET NULL (coluna)`; policy.int.test.ts confere no catálogo.
--> statement-breakpoint
ALTER TABLE app.communication_permissions ADD CONSTRAINT communication_permissions_row_fk
  FOREIGN KEY (organization_id, import_row_id)
  REFERENCES app.import_rows (organization_id, id) ON DELETE SET NULL (import_row_id);
--> statement-breakpoint
ALTER TABLE app.permission_attestations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.permission_attestations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY permission_attestations_select ON app.permission_attestations FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
ALTER TABLE app.communication_permissions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.communication_permissions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY communication_permissions_select ON app.communication_permissions FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
ALTER TABLE app.suppression_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.suppression_entries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY suppression_entries_select ON app.suppression_entries FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Atestado (D6, condição 3): usuário autenticado da transação, pela web, na organização do
-- contexto, com membership ativo e papel efetivo owner/admin igual ao registrado, e
-- reautenticação de até 10 minutos (sem horário futuro). attested_at é o horário do banco.
CREATE POLICY permission_attestations_insert ON app.permission_attestations FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND attested_by = app.current_user_id()
    AND current_user = 'retorna_app'
    AND attested_at = now()
    AND reauthenticated_at <= now()
    AND reauthenticated_at >= now() - interval '10 minutes'
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = permission_attestations.organization_id
        AND m.user_id = permission_attestations.attested_by
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin')
        AND m.role = permission_attestations.attester_role
    )
  );
--> statement-breakpoint
-- Permissões e supressões: gravadas pelo worker, com horário de registro do banco.
CREATE POLICY communication_permissions_insert ON app.communication_permissions FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id() AND recorded_at = now());
--> statement-breakpoint
CREATE POLICY suppression_entries_insert ON app.suppression_entries FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id() AND created_at = now());
--> statement-breakpoint
-- Privilégios mínimos. Nenhum UPDATE, DELETE ou TRUNCATE.
--> statement-breakpoint
REVOKE ALL ON app.permission_attestations, app.communication_permissions, app.suppression_entries FROM retorna_app, retorna_worker;
--> statement-breakpoint
GRANT SELECT ON app.permission_attestations, app.communication_permissions, app.suppression_entries TO retorna_app, retorna_worker;
--> statement-breakpoint
GRANT INSERT ON app.permission_attestations TO retorna_app;
--> statement-breakpoint
GRANT INSERT ON app.communication_permissions, app.suppression_entries TO retorna_worker;
