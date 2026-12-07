-- Etapa 2, PR 2.7c-1 (D12): DELETE estritamente controlado para a exclusão
-- de contato executada na web (eraseContact) e UPDATE mínimo em deals para
-- o desvínculo/expurgo de conteúdo pessoal.
-- As políticas *_delete de 0007 eram apenas organizacionais ("para quando
-- um PR futuro conceder o privilégio"). Este é esse PR, e o privilégio da
-- web exige mais que a organização: membro ATIVO com papel owner/admin.
-- Padrão de 0013: as políticas genéricas são substituídas por políticas por
-- papel (TO ...), para que o grant novo não herde a política ampla.
--   - contacts / import_rows: DELETE só para retorna_app com membership
--     owner/admin ativa; retorna_worker mantém a política organizacional
--     original (sem grant de DELETE — defesa em profundidade).
--   - deals: UPDATE da web restrito às colunas do desvínculo, com a mesma
--     condição de membership; o worker mantém UPDATE amplo pela política
--     organizacional própria.
-- Nenhum privilégio novo em audit_log ou suppression_entries.
DROP POLICY contacts_delete ON app.contacts;
--> statement-breakpoint
CREATE POLICY contacts_delete_worker ON app.contacts FOR DELETE
  TO retorna_worker
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contacts_delete_migrator ON app.contacts FOR DELETE
  TO retorna_migrator
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contacts_delete_web ON app.contacts FOR DELETE
  TO retorna_app
  USING (
    organization_id = app.current_organization_id()
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = contacts.organization_id
        AND m.user_id = app.current_user_id()
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin')
    )
  );
--> statement-breakpoint
DROP POLICY import_rows_delete ON app.import_rows;
--> statement-breakpoint
CREATE POLICY import_rows_delete_worker ON app.import_rows FOR DELETE
  TO retorna_worker
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_rows_delete_migrator ON app.import_rows FOR DELETE
  TO retorna_migrator
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_rows_delete_web ON app.import_rows FOR DELETE
  TO retorna_app
  USING (
    organization_id = app.current_organization_id()
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = import_rows.organization_id
        AND m.user_id = app.current_user_id()
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin')
    )
  );
--> statement-breakpoint
DROP POLICY deals_update ON app.deals;
--> statement-breakpoint
CREATE POLICY deals_update_worker ON app.deals FOR UPDATE
  TO retorna_worker
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_update_migrator ON app.deals FOR UPDATE
  TO retorna_migrator
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_update_web ON app.deals FOR UPDATE
  TO retorna_app
  USING (
    organization_id = app.current_organization_id()
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = deals.organization_id
        AND m.user_id = app.current_user_id()
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY companies_update ON app.companies;
--> statement-breakpoint
CREATE POLICY companies_update_worker ON app.companies FOR UPDATE
  TO retorna_worker
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY companies_update_migrator ON app.companies FOR UPDATE
  TO retorna_migrator
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY companies_update_web ON app.companies FOR UPDATE
  TO retorna_app
  USING (
    organization_id = app.current_organization_id()
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = companies.organization_id
        AND m.user_id = app.current_user_id()
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY deals_delete ON app.deals;
--> statement-breakpoint
CREATE POLICY deals_delete_worker ON app.deals FOR DELETE
  TO retorna_worker
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_delete_migrator ON app.deals FOR DELETE
  TO retorna_migrator
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_delete_web ON app.deals FOR DELETE
  TO retorna_app
  USING (
    organization_id = app.current_organization_id()
    AND EXISTS (
      SELECT 1 FROM app.memberships m
      WHERE m.organization_id = deals.organization_id
        AND m.user_id = app.current_user_id()
        AND m.status = 'active'
        AND m.role IN ('owner', 'admin')
    )
  );
--> statement-breakpoint
GRANT DELETE ON app.contacts, app.import_rows, app.deals TO retorna_app;
--> statement-breakpoint
GRANT UPDATE (contact_id, title, loss_reason_raw, raw, updated_at) ON app.deals TO retorna_app;
--> statement-breakpoint
GRANT UPDATE (name, name_normalized, updated_at) ON app.companies TO retorna_app;
