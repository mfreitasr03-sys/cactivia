-- Etapa 2, PR 2.5a — RLS, política de inserção e privilégios mínimos de import_declarations.
-- Escrita à mão, no padrão da migração 0009. Tabela somente inserção: só políticas de
-- SELECT e INSERT; nenhum UPDATE/DELETE.
--> statement-breakpoint
ALTER TABLE app.import_declarations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_declarations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY import_declarations_select ON app.import_declarations FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Declaração (D6, §12.9): usuário autenticado da transação, pela web, na organização do
-- contexto, com membership ativo e papel efetivo de importação (owner/admin/operator)
-- igual ao registrado. Sem janela de reautenticação (essa exigência é só do atestado,
-- §10.2). declared_at é o horário do banco.
CREATE POLICY import_declarations_insert ON app.import_declarations FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND declared_by = app.current_user_id()
    AND current_user = 'retorna_app'
    AND declared_at = now()
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = import_declarations.organization_id
        AND m.user_id = import_declarations.declared_by
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin', 'operator')
        AND m.role = import_declarations.declarant_role
    )
  );
--> statement-breakpoint
-- Privilégios mínimos. Nenhum UPDATE, DELETE ou TRUNCATE.
--> statement-breakpoint
REVOKE ALL ON app.import_declarations FROM retorna_app, retorna_worker;
--> statement-breakpoint
GRANT SELECT ON app.import_declarations TO retorna_app, retorna_worker;
--> statement-breakpoint
GRANT INSERT ON app.import_declarations TO retorna_app;
