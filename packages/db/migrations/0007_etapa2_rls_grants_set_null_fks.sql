-- Etapa 2, PR 2.2 — RLS, políticas, privilégios mínimos e FKs com SET NULL por coluna.
-- Escrita à mão. As FKs abaixo não estão no schema.ts porque o Drizzle não expressa
-- `ON DELETE SET NULL (coluna)`; uma FK composta com SET NULL simples anularia também
-- organization_id (NOT NULL) e o expurgo falharia. canonical.int.test.ts confere no catálogo.
--> statement-breakpoint
ALTER TABLE app.timeline_events ADD CONSTRAINT timeline_events_row_fk FOREIGN KEY (organization_id, import_row_id)
  REFERENCES app.import_rows (organization_id, id) ON DELETE SET NULL (import_row_id);
--> statement-breakpoint
ALTER TABLE app.field_observations ADD CONSTRAINT field_observations_row_fk FOREIGN KEY (organization_id, import_row_id)
  REFERENCES app.import_rows (organization_id, id) ON DELETE SET NULL (import_row_id);
--> statement-breakpoint
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_contact_fk FOREIGN KEY (organization_id, contact_id)
  REFERENCES app.contacts (organization_id, id) ON DELETE SET NULL (contact_id);
--> statement-breakpoint
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_company_fk FOREIGN KEY (organization_id, company_id)
  REFERENCES app.companies (organization_id, id) ON DELETE SET NULL (company_id);
--> statement-breakpoint
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_deal_fk FOREIGN KEY (organization_id, deal_id)
  REFERENCES app.deals (organization_id, id) ON DELETE SET NULL (deal_id);
--> statement-breakpoint
-- RLS habilitado e forçado (teste-guarda).
--> statement-breakpoint
ALTER TABLE app.data_sources ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.data_sources FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.mapping_profiles ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.mapping_profiles FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_jobs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_files ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_files FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_rows ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_rows FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.external_refs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.external_refs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.companies ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.companies FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.contacts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.contacts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.contact_channels ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.contact_channels FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.deals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.deals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.timeline_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.timeline_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.field_observations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.field_observations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Políticas por organização. Sem privilégio de DELETE nesta etapa: a política de
-- DELETE só delimita a organização para quando um PR futuro conceder o privilégio.
--> statement-breakpoint
CREATE POLICY data_sources_select ON app.data_sources FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Anti-forjamento: created_by é o usuário autenticado da transação, só pela web.
CREATE POLICY data_sources_insert ON app.data_sources FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND created_by = app.current_user_id()
    AND current_user = 'retorna_app'
  );
--> statement-breakpoint
CREATE POLICY data_sources_update ON app.data_sources FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY data_sources_delete ON app.data_sources FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY mapping_profiles_select ON app.mapping_profiles FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY mapping_profiles_insert ON app.mapping_profiles FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY mapping_profiles_update ON app.mapping_profiles FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY mapping_profiles_delete ON app.mapping_profiles FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_jobs_select ON app.import_jobs FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Anti-forjamento: created_by é o usuário autenticado da transação, só pela web.
CREATE POLICY import_jobs_insert ON app.import_jobs FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND created_by = app.current_user_id()
    AND current_user = 'retorna_app'
  );
--> statement-breakpoint
CREATE POLICY import_jobs_update ON app.import_jobs FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_jobs_delete ON app.import_jobs FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_files_select ON app.import_files FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_files_insert ON app.import_files FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_files_update ON app.import_files FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_files_delete ON app.import_files FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_rows_select ON app.import_rows FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_rows_insert ON app.import_rows FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_rows_update ON app.import_rows FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY import_rows_delete ON app.import_rows FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY external_refs_select ON app.external_refs FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY external_refs_insert ON app.external_refs FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY external_refs_update ON app.external_refs FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY external_refs_delete ON app.external_refs FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY companies_select ON app.companies FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY companies_insert ON app.companies FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY companies_update ON app.companies FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY companies_delete ON app.companies FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contacts_select ON app.contacts FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contacts_insert ON app.contacts FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contacts_update ON app.contacts FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contacts_delete ON app.contacts FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contact_channels_select ON app.contact_channels FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contact_channels_insert ON app.contact_channels FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contact_channels_update ON app.contact_channels FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY contact_channels_delete ON app.contact_channels FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_select ON app.deals FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_insert ON app.deals FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_update ON app.deals FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY deals_delete ON app.deals FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Somente inserção: apenas SELECT e INSERT (sem política de UPDATE ou DELETE).
--> statement-breakpoint
CREATE POLICY timeline_events_select ON app.timeline_events FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY timeline_events_insert ON app.timeline_events FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY field_observations_select ON app.field_observations FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY field_observations_insert ON app.field_observations FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Privilégios mínimos: substitui os defaults amplos do schema app. Nenhum DELETE.
--> statement-breakpoint
REVOKE ALL ON app.data_sources, app.mapping_profiles, app.import_jobs, app.import_files, app.import_rows, app.external_refs, app.companies, app.contacts, app.contact_channels, app.deals, app.timeline_events, app.field_observations FROM retorna_app, retorna_worker;
--> statement-breakpoint
GRANT SELECT ON app.data_sources, app.mapping_profiles, app.import_jobs, app.import_files, app.import_rows, app.external_refs, app.companies, app.contacts, app.contact_channels, app.deals, app.timeline_events, app.field_observations TO retorna_app, retorna_worker;
--> statement-breakpoint
GRANT INSERT, UPDATE (name, config, updated_at) ON app.data_sources TO retorna_app;
--> statement-breakpoint
GRANT INSERT, UPDATE (name, column_map, updated_at) ON app.mapping_profiles TO retorna_app;
--> statement-breakpoint
GRANT INSERT, UPDATE (status, updated_at) ON app.import_jobs TO retorna_app;
--> statement-breakpoint
GRANT INSERT ON app.import_files TO retorna_app;
--> statement-breakpoint
GRANT UPDATE (status, stats, row_count, completed_at, updated_at) ON app.import_jobs TO retorna_worker;
--> statement-breakpoint
GRANT INSERT, UPDATE ON app.import_rows, app.companies, app.contacts, app.contact_channels, app.deals TO retorna_worker;
--> statement-breakpoint
GRANT INSERT ON app.external_refs, app.timeline_events, app.field_observations TO retorna_worker;
