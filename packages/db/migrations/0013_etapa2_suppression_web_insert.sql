-- Etapa 2, PR 2.7a (autorizado): a criação manual de supressão por ação
-- autenticada na web (opt-out/bloqueio operacional, §10.4 + I6) exige que o
-- papel retorna_app insira em app.suppression_entries — hoje só o worker
-- insere, sob uma política genérica que, combinada ao novo grant, permitiria
-- à web inserir sem vínculo com o ator. Esta migration:
--   1. substitui a política de INSERT por duas, uma por papel;
--   2. concede INSERT à web, e nada além (sem UPDATE/DELETE, sem outros papéis).
-- A política da web espelha o padrão do atestado (0009): organização do
-- contexto, created_at = now(), created_by = usuário autenticado da
-- transação, membership ativo com papel owner/admin/operator e, em
-- substituições, reviewed_by = o próprio usuário (o revisor não vem do
-- payload). A do worker permanece equivalente à original.
DROP POLICY suppression_entries_insert ON app.suppression_entries;
--> statement-breakpoint
CREATE POLICY suppression_entries_insert_worker ON app.suppression_entries FOR INSERT
  TO retorna_worker
  WITH CHECK (organization_id = app.current_organization_id() AND created_at = now());
--> statement-breakpoint
CREATE POLICY suppression_entries_insert_web ON app.suppression_entries FOR INSERT
  TO retorna_app
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND created_at = now()
    AND created_by = app.current_user_id()
    AND (supersedes_id IS NULL OR reviewed_by = app.current_user_id())
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = suppression_entries.organization_id
        AND m.user_id = suppression_entries.created_by
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin', 'operator')
    )
  );
--> statement-breakpoint
GRANT INSERT ON app.suppression_entries TO retorna_app;
