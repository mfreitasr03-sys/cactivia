-- Revisão do PR #3: eventos de ator 'user' só pelo papel da aplicação web.
-- O worker não tem sessão de usuário e registra exclusivamente eventos 'system'.
-- O usuário da transação é definido pela aplicação; a autenticidade da identidade
-- vem da sessão verificada na web (Etapa 1, PR 3), não do banco.
DROP POLICY audit_log_insert ON app.audit_log;
--> statement-breakpoint
CREATE POLICY audit_log_insert ON app.audit_log FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND (
      (actor_type = 'user' AND actor_id = app.current_user_id() AND current_user = 'retorna_app')
      OR (actor_type = 'system' AND current_user = 'retorna_worker')
    )
  );
