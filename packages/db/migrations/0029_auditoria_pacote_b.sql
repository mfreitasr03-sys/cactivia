ALTER TABLE "app"."import_files" DROP CONSTRAINT "import_files_part_number";--> statement-breakpoint
ALTER TABLE "app"."import_files" ADD CONSTRAINT "import_files_part_number" CHECK ("app"."import_files"."part_number" between 1 and 64);--> statement-breakpoint
-- Auditoria completa, Pacote B (banco/filas) — parte manual.
-- 1) Default privileges amplos da 0001 revogados: tabela/sequência futura no
-- schema app nasce SEM acesso a app/worker (fail-closed); cada migration
-- concede explicitamente o mínimo, como já é o padrão desde a 0004.
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM retorna_app, retorna_worker;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  REVOKE USAGE, SELECT ON SEQUENCES FROM retorna_app, retorna_worker;
--> statement-breakpoint
-- 2) Segunda barreira: intenção de expurgo só nasce de membro owner/admin
-- ativo da organização do contexto (antes: qualquer sessão com o GUC da org
-- forjava intenção e disparava o expurgo). Funções controladas (current_user
-- = migrador dentro de SECURITY DEFINER: gate G1, finalize assíncrono) seguem
-- o canal próprio já validado.
DROP POLICY IF EXISTS file_purge_intents_insert ON app.file_purge_intents;
--> statement-breakpoint
CREATE POLICY file_purge_intents_insert ON app.file_purge_intents FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND (
      current_user = 'retorna_migrator'
      OR EXISTS (
        SELECT 1 FROM app.memberships m
         WHERE m.organization_id = file_purge_intents.organization_id
           AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
           AND m.status = 'active'
           AND m.role IN ('owner', 'admin')
      )
    )
  );
--> statement-breakpoint
-- 3) Segunda barreira: solicitação de exclusão assíncrona não forjável —
-- requested_by é o usuário do contexto, membro owner/admin ativo, e o
-- contato existe nesta organização (antes: INSERT livre sob o GUC da org,
-- com requested_by/contato arbitrários, executado depois pelo worker).
DROP POLICY IF EXISTS erasure_requests_insert ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_insert ON app.erasure_requests FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND (
      current_user = 'retorna_migrator'
      OR (
        requested_by = nullif(current_setting('app.user_id', true), '')::uuid
        AND EXISTS (
          SELECT 1 FROM app.memberships m
           WHERE m.organization_id = erasure_requests.organization_id
             AND m.user_id = erasure_requests.requested_by
             AND m.status = 'active'
             AND m.role IN ('owner', 'admin')
        )
        AND EXISTS (
          SELECT 1 FROM app.contacts c
           WHERE c.id = erasure_requests.contact_id
             AND c.organization_id = erasure_requests.organization_id
        )
      )
    )
  );
--> statement-breakpoint
-- 4) Metadata de auditoria com allowlist por ação (espelho de
-- packages/core/src/audit): chave fora da lista, metadata não-objeto ou
-- acima de 8 KiB é recusada no banco, inclusive em INSERT direto. Ação
-- desconhecida só passa com metadata vazia (seeds/testes legados).
CREATE OR REPLACE FUNCTION app.audit_metadata_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_allowed text[];
  v_key text;
BEGIN
  IF jsonb_typeof(NEW.metadata) <> 'object' OR pg_column_size(NEW.metadata) > 8192 THEN
    RAISE EXCEPTION 'audit_log: metadata fora do formato permitido'
      USING ERRCODE = '42501';
  END IF;
  v_allowed := CASE NEW.action
    WHEN 'organization.created' THEN ARRAY[]::text[]
    WHEN 'member.role_changed' THEN ARRAY['from', 'to']
    WHEN 'member.removed' THEN ARRAY['role']
    WHEN 'invitation.created' THEN ARRAY['role', 'replacedPending']
    WHEN 'invitation.accepted' THEN ARRAY['role']
    WHEN 'import.created' THEN ARRAY['kind']
    WHEN 'import.finalized' THEN ARRAY['byteSize', 'rowCount']
    WHEN 'import.canceled' THEN ARRAY[]::text[]
    WHEN 'import.declared' THEN ARRAY['declarationTextVersion']
    WHEN 'import.enqueued' THEN ARRAY['messageId']
    WHEN 'import.enqueue_failed' THEN ARRAY['reason']
    WHEN 'import.enqueue_inconsistent' THEN ARRAY['reason']
    WHEN 'import.failed' THEN ARRAY['failure_stage', 'failureStage', 'reason']
    WHEN 'import.completed' THEN ARRAY['committed', 'invalid', 'conflict', 'duplicate_in_file', 'skipped', 'erasure_suppressed']
    WHEN 'import.data_purged' THEN ARRAY['filesDeleted', 'rowsDeleted', 'retentionDays', 'purgedAt']
    WHEN 'import.erasure_purged' THEN ARRAY['filesDeleted', 'rowsDeleted', 'intentsCompleted', 'intentsNotApplicable', 'purgedAt', 'preserved', 'justification']
    WHEN 'suppression.block_created' THEN ARRAY['channel', 'purpose', 'reason', 'keyVersion', 'origin']
    WHEN 'suppression.block_released' THEN ARRAY['releasedEntryId', 'justification']
    WHEN 'permission.revoked' THEN ARRAY['purpose', 'revocationSource']
    WHEN 'recovery_list.created' THEN ARRAY['universe', 'purpose', 'channels']
    WHEN 'recovery_list.calculated' THEN ARRAY['counts', 'calculationVersion']
    WHEN 'contact.erased' THEN ARRAY['reasonCode', 'counts', 'suppressionsEnsured', 'requestRef', 'requestedBy', 'asyncRequestId']
    ELSE ARRAY[]::text[]
  END;
  FOR v_key IN SELECT jsonb_object_keys(NEW.metadata) LOOP
    IF NOT (v_key = ANY (v_allowed)) THEN
      RAISE EXCEPTION 'audit_log: chave de metadata nao permitida para a acao'
        USING ERRCODE = '42501';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.audit_metadata_guard() FROM PUBLIC;
--> statement-breakpoint
DROP TRIGGER IF EXISTS audit_log_metadata_guard ON app.audit_log;
--> statement-breakpoint
CREATE TRIGGER audit_log_metadata_guard
  BEFORE INSERT ON app.audit_log
  FOR EACH ROW EXECUTE FUNCTION app.audit_metadata_guard();
--> statement-breakpoint
-- 5) Descoberta do reconciliador de importações `queued` (sem PII: só ids e
-- idade). Job declarado cuja publicação se perdeu não fica na fila para
-- sempre: o tique do worker republica via ensureImportEnqueued idempotente.
CREATE OR REPLACE FUNCTION app.list_queued_imports(p_limit int)
RETURNS TABLE (organization_id uuid, import_job_id uuid, queued_since timestamptz)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
  SELECT j.organization_id, j.id, j.created_at
    FROM app.import_jobs j
   WHERE j.status = 'queued'
     AND j.created_at < now() - interval '5 minutes'
   ORDER BY j.created_at, j.id
   LIMIT least(greatest(coalesce(p_limit, 20), 1), 100);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.list_queued_imports(int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.list_queued_imports(int) TO retorna_worker;
--> statement-breakpoint
-- 6) Retenção de erasure_requests: MECANISMO parametrizado, sem prazo
-- embutido e sem agendamento — o prazo definitivo é PD-13 (jurídico, gate
-- aberto). Só solicitações terminais além do prazo informado são removidas;
-- identidades de terminais são limpas antes (failed pode reter snapshot).
-- Chamada manual/operacional com prazo explícito; nada roda sozinho.
CREATE OR REPLACE FUNCTION app.purge_erasure_requests(p_retention_days int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_scrubbed int := 0;
  v_deleted int := 0;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 THEN
    RAISE EXCEPTION 'purge_erasure_requests: prazo explicito obrigatorio (PD-13)'
      USING ERRCODE = '22023';
  END IF;
  UPDATE app.erasure_requests
     SET identities = '{}'::jsonb, purge_jobs = '[]'::jsonb, request_ref = NULL,
         updated_at = now()
   WHERE status IN ('completed', 'failed')
     AND coalesce(completed_at, updated_at) < now() - make_interval(days => p_retention_days)
     AND (identities <> '{}'::jsonb OR purge_jobs <> '[]'::jsonb OR request_ref IS NOT NULL);
  GET DIAGNOSTICS v_scrubbed = ROW_COUNT;
  DELETE FROM app.erasure_requests
   WHERE status IN ('completed', 'failed')
     AND coalesce(completed_at, updated_at) < now() - make_interval(days => p_retention_days);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN jsonb_build_object('scrubbed', v_scrubbed, 'deleted', v_deleted,
                            'retentionDays', p_retention_days);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_erasure_requests(int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_erasure_requests(int) TO retorna_worker;
--> statement-breakpoint
-- 7) Expurgo F1 com membership (ver passo 1.1 na função).
CREATE OR REPLACE FUNCTION app.purge_import_job_files(p_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_org uuid;
  v_ctx uuid;
  v_status text;
  v_completed_at timestamptz;
  v_pending int;
  v_files int := 0;
  v_rows int := 0;
  v_completed int := 0;
  v_not_applicable int := 0;
BEGIN
  -- Passo 0: trava o job e lê organização, estado e marcador terminal.
  -- NOTA (correção sobre o plano §5.2): a premissa "SECURITY DEFINER ignora
  -- RLS" NÃO vale com FORCE RLS — a leitura é filtrada pelo contexto do
  -- chamador mesmo dentro da função (verificado empiricamente: com
  -- `row_security = off` a consulta ERRA — "query would be affected by
  -- row-level security policy" — e a única saída seria NO FORCE em
  -- import_jobs ou BYPASSRLS ao migrador, ambas fora do escopo da M1).
  -- Consequência: um job de outra organização é indistinguível de job
  -- inexistente para F1 (o SELECT não o vê) e a recusa observável é
  -- refused_job_not_found — o mesmo comportamento de D12/erase_contact (0019)
  -- para contato de outra org. O isolamento NÃO depende da comparação abaixo:
  -- ele é garantido pelo próprio RLS (F1 não vê nem toca dados de outra org —
  -- provado por T-M1-23); a comparação do passo 1 permanece como
  -- defesa-em-profundidade (dispararia se o RLS fosse relaxado) e preserva o
  -- código refused_wrong_organization (C-2) no código.
  SELECT organization_id, status, completed_at INTO v_org, v_status, v_completed_at
    FROM app.import_jobs WHERE id = p_job_id FOR UPDATE;
  IF v_org IS NULL THEN
    -- Recusa como desfecho (§5.2 passo 3), não erro: SQLSTATE padronizado
    -- preservado no retorno.
    RETURN jsonb_build_object('outcome', 'refused_job_not_found', 'sqlstate', 'P0002');
  END IF;

  -- Passo 1 (C-1): isolamento organizacional ANTES de qualquer DELETE.
  -- A comparação é direta (não é verificação de membership de usuário — o
  -- worker não tem user_id — nem uma asserção sobre RLS). A leitura do passo
  -- 0 é filtrada pelo RLS (ver nota acima); a comparação permanece como
  -- defesa-em-profundidade. app.current_organization_id() lança erro sem
  -- contexto de tenant (falha fechada).
  v_ctx := app.current_organization_id();
  IF v_org IS DISTINCT FROM v_ctx THEN
    RETURN jsonb_build_object('outcome', 'refused_wrong_organization', 'sqlstate', '42501');
  END IF;

  -- Pacote B (segunda barreira): chamada pela web (session_user =
  -- retorna_app) exige membership owner/admin ativa do usuário do contexto;
  -- o worker (sistema, sem usuário) segue o canal das intenções. Antes,
  -- qualquer sessão com o GUC da org disparava o expurgo.
  IF session_user = 'retorna_app' AND NOT EXISTS (
    SELECT 1 FROM app.memberships m
     WHERE m.organization_id = v_org
       AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
       AND m.status = 'active'
       AND m.role IN ('owner', 'admin')
  ) THEN
    RETURN jsonb_build_object('outcome', 'refused_forbidden', 'sqlstate', '42501');
  END IF;

  -- Passo 2: revalidação — estado terminal com marcador confiável
  -- (`completed`, ou `failed` com completed_at, isto é, failed-worker;
  -- `failed`-web e `canceled` não têm marcador confiável e são recusados)
  -- e ao menos uma intenção pendente (a intenção é a confirmação da exclusão).
  IF NOT (v_status = 'completed' OR (v_status = 'failed' AND v_completed_at IS NOT NULL)) THEN
    RETURN jsonb_build_object('outcome', 'refused_non_terminal');
  END IF;
  SELECT count(*)::int INTO v_pending FROM app.file_purge_intents
   WHERE organization_id = v_org AND import_job_id = p_job_id AND status = 'pending';
  IF v_pending = 0 THEN
    RETURN jsonb_build_object('outcome', 'refused_unconfirmed');
  END IF;

  -- Passo 3: expurgo dos bytes e das linhas restantes do job. O filtro por
  -- organização é defesa em profundidade (a FK já garante que os arquivos e
  -- as linhas do job pertencem à organização do job).
  DELETE FROM app.import_files WHERE import_job_id = p_job_id AND organization_id = v_org;
  GET DIAGNOSTICS v_files = ROW_COUNT;
  DELETE FROM app.import_rows WHERE import_job_id = p_job_id AND organization_id = v_org;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  -- Passo 4: transição das intenções pendentes (só desta organização).
  IF v_files + v_rows > 0 THEN
    UPDATE app.file_purge_intents
       SET status = 'completed', completed_at = now(),
           completed_files_deleted = v_files, completed_rows_deleted = v_rows,
           updated_at = now()
     WHERE organization_id = v_org AND import_job_id = p_job_id AND status = 'pending';
    GET DIAGNOSTICS v_completed = ROW_COUNT;
  ELSE
    UPDATE app.file_purge_intents
       SET status = 'not_applicable', completed_at = now(),
           completed_files_deleted = 0, completed_rows_deleted = 0,
           updated_at = now()
     WHERE organization_id = v_org AND import_job_id = p_job_id AND status = 'pending';
    GET DIAGNOSTICS v_not_applicable = ROW_COUNT;
  END IF;

  -- Passo 5: marcador atômico em stats (P1/P2), mesma transação dos DELETEs.
  UPDATE app.import_jobs
     SET stats = coalesce(stats, '{}'::jsonb) || jsonb_build_object('file_purge', jsonb_build_object(
       'at', now(), 'filesDeleted', v_files, 'rowsDeleted', v_rows,
       'intentsCompleted', v_completed, 'intentsNotApplicable', v_not_applicable))
   WHERE id = p_job_id;

  -- Passo 6 (B1/X1, migration 0023): manutenção do registro de
  -- descoberta na MESMA transação do expurgo. O recompute reflete a
  -- transição das intenções feita no passo 4. Se a manutenção falhar,
  -- a transação aborta e a intenção segue `pending` (fail-closed) — o
  -- próximo tique retenta. A chamada roda como migrador (SECURITY
  -- DEFINER encadeado): nenhum EXECUTE direto ao worker é necessário.
  PERFORM app.refresh_pending_purge_org();

  RETURN jsonb_build_object(
    'outcome', 'purged',
    'filesDeleted', v_files,
    'rowsDeleted', v_rows,
    'intentsCompleted', v_completed,
    'intentsNotApplicable', v_not_applicable);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_import_job_files(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_import_job_files(uuid) TO retorna_app, retorna_worker;
--> statement-breakpoint
-- Policies estreitas do dono para as funções controladas acima (FORCE RLS
-- filtraria o próprio migrador): reconciliador só enxerga jobs `queued`;
-- retenção só toca solicitações terminais. Nenhum papel de execução ganha
-- leitura/escrita nova com isto.
DROP POLICY IF EXISTS import_jobs_reconciler_select ON app.import_jobs;
--> statement-breakpoint
CREATE POLICY import_jobs_reconciler_select ON app.import_jobs FOR SELECT
  TO retorna_migrator USING (status = 'queued');
--> statement-breakpoint
DROP POLICY IF EXISTS erasure_requests_retention_update ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_retention_update ON app.erasure_requests FOR UPDATE
  TO retorna_migrator
  USING (status IN ('completed', 'failed'))
  WITH CHECK (status IN ('completed', 'failed'));
--> statement-breakpoint
DROP POLICY IF EXISTS erasure_requests_retention_delete ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_retention_delete ON app.erasure_requests FOR DELETE
  TO retorna_migrator USING (status IN ('completed', 'failed'));
--> statement-breakpoint
-- Policies de leitura/escrita dessas duas tabelas em forma null-safe: sem
-- contexto de tenant, a comparação é falsa (fail-closed) em vez de lançar —
-- é o que permite às funções controladas acima (dono, sem GUC de org)
-- enxergarem só o recorte das policies estreitas do migrador.
DROP POLICY IF EXISTS import_jobs_select ON app.import_jobs;
--> statement-breakpoint
CREATE POLICY import_jobs_select ON app.import_jobs FOR SELECT
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
--> statement-breakpoint
DROP POLICY IF EXISTS import_jobs_update ON app.import_jobs;
--> statement-breakpoint
CREATE POLICY import_jobs_update ON app.import_jobs FOR UPDATE
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
--> statement-breakpoint
DROP POLICY IF EXISTS import_jobs_delete ON app.import_jobs;
--> statement-breakpoint
CREATE POLICY import_jobs_delete ON app.import_jobs FOR DELETE
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
--> statement-breakpoint
DROP POLICY IF EXISTS erasure_requests_select ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_select ON app.erasure_requests FOR SELECT
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
--> statement-breakpoint
DROP POLICY IF EXISTS erasure_requests_update ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_update ON app.erasure_requests FOR UPDATE
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
