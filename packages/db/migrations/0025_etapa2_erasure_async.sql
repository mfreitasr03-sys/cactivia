CREATE TABLE "app"."erasure_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"reason_code" text NOT NULL,
	"request_ref" text,
	"counts" jsonb NOT NULL,
	"purge_job_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"purge_jobs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"identities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"deleted_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"suppressions_ensured" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"phase" text DEFAULT 'suppressions' NOT NULL,
	"closing_rounds" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erasure_requests_reason_code" CHECK ("app"."erasure_requests"."reason_code" in ('titular_request', 'legal_order', 'internal_review')),
	CONSTRAINT "erasure_requests_request_ref" CHECK ("app"."erasure_requests"."request_ref" is null or "app"."erasure_requests"."request_ref" ~ '^[A-Za-z0-9._:-]{1,100}$'),
	CONSTRAINT "erasure_requests_status" CHECK ("app"."erasure_requests"."status" in ('pending', 'processing', 'completed', 'failed')),
	CONSTRAINT "erasure_requests_phase" CHECK ("app"."erasure_requests"."phase" in ('suppressions', 'staging', 'deals', 'records', 'closing', 'finalize')),
	CONSTRAINT "erasure_requests_suppressions_ensured" CHECK ("app"."erasure_requests"."suppressions_ensured" >= 0),
	CONSTRAINT "erasure_requests_closing_rounds" CHECK ("app"."erasure_requests"."closing_rounds" >= 0),
	CONSTRAINT "erasure_requests_attempts" CHECK ("app"."erasure_requests"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ops"."pending_erasure_orgs" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"oldest_pending_at" timestamp with time zone NOT NULL,
	"pending_requests" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_erasure_orgs_pending_requests" CHECK ("ops"."pending_erasure_orgs"."pending_requests" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."erasure_requests" ADD CONSTRAINT "erasure_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "erasure_requests_org_status_created_idx" ON "app"."erasure_requests" USING btree ("organization_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "erasure_requests_org_contact_active_idx" ON "app"."erasure_requests" USING btree ("organization_id","contact_id") WHERE "app"."erasure_requests"."status" in ('pending', 'processing');
--> statement-breakpoint
-- Etapa 2.7c-5 — exclusão assíncrona acima de 20 mil registros.
-- Decisões D-1–D-9 aprovadas por Marlon (2026-12-10) e implementação
-- autorizada em 2026-12-11, com D-5 na opção (c) — solicitação durável +
-- função controlada, sem assinatura Ed25519 — e D-4 na opção (a) — função
-- controlada com ator `system` (ressalva jurídica registrada como risco).
-- Correção pós-auditoria (PR #29, autorizada por Marlon em 2026-12-11;
-- a 0025 só existia nesta PR, sem aplicação em nenhum ambiente): A-1/A-1b
-- na fase records (permissões folha→raiz, canais só após esgotá-las) e
-- guarda de transição de status/phase + grant de UPDATE do worker
-- estreitado — ver comentários nos pontos.
-- A parte acima (tabelas + FK + índices) foi gerada por `drizzle-kit
-- generate` a partir de packages/db/src/schema.ts; abaixo, a parte manual
-- (RLS, policies, grants, funções controladas), no padrão 0021/0023/0024.
--
-- `contact_id` SEM FK (§2.2.2): a FK seria destruída pela própria
-- conclusão (o DELETE do contato apagaria o registro da operação) ou
-- perderia a chave da operação (SET NULL). A solicitação sobrevive à
-- conclusão como registro durável; a integridade é do protocolo.
-- `identities` (§2.1: contagens, identidades e jobs) guarda o snapshot de
-- identidades + tuplas HMAC do pedido para as fases derivarem predicados e
-- blocks sem a chave HMAC no banco e sem depender dos canais (apagados na
-- fase `records`); é limpo no fechamento. `purge_jobs` guarda as contagens
-- por job da descoberta para criar as intenções no fechamento.
COMMENT ON COLUMN app.erasure_requests.contact_id IS
  'Sem FK de proposito (2.7c-5, spec 2.2.2): a conclusao apaga o contato e a solicitacao precisa sobreviver como registro duravel da operacao.';
--> statement-breakpoint
COMMENT ON COLUMN app.erasure_requests.identities IS
  'Snapshot de identidades + tuplas HMAC do pedido (2.7c-5). Limpo ({}) na transacao de fechamento: a solicitacao concluida nao retem PII.';
--> statement-breakpoint
ALTER TABLE app.erasure_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.erasure_requests FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS erasure_requests_select ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_select ON app.erasure_requests FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY IF EXISTS erasure_requests_insert ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_insert ON app.erasure_requests FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY IF EXISTS erasure_requests_update ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_update ON app.erasure_requests FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
-- M8 (D-7): policy dedicada do monitor, no padrão da exceção D-4 da 0024
-- (organizations_monitor_select). Propósito único: idade global da
-- solicitação pendente mais antiga. O grant é só das colunas
-- (status, created_at) — nenhuma PII, nenhum id.
DROP POLICY IF EXISTS erasure_requests_monitor_select ON app.erasure_requests;
--> statement-breakpoint
CREATE POLICY erasure_requests_monitor_select ON app.erasure_requests FOR SELECT
  TO retorna_monitor USING (true);
--> statement-breakpoint
-- Neutraliza os default privileges da 0001 e o acesso público; concessões
-- estreitas por papel (§2.6). Criação só pelo app; o worker só registra a
-- tentativa e devolve a solicitação a `pending` (attempts/last_error/
-- status/updated_at) — fase, contagens e conclusão só mudam dentro das
-- funções controladas (guarda de transição abaixo, achado médio das
-- auditorias da PR #29); sem DELETE para nenhum papel de execução;
-- monitor só lê (status, created_at) para o M8.
REVOKE ALL ON app.erasure_requests FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON app.erasure_requests FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
GRANT SELECT, INSERT ON app.erasure_requests TO retorna_app;
--> statement-breakpoint
GRANT SELECT ON app.erasure_requests TO retorna_worker;
--> statement-breakpoint
GRANT UPDATE (status, attempts, last_error, updated_at)
  ON app.erasure_requests TO retorna_worker;
--> statement-breakpoint
GRANT SELECT (status, created_at) ON app.erasure_requests TO retorna_monitor;
--> statement-breakpoint
-- Guarda de transição (spec §2.4; achado médio das auditorias da PR #29):
-- status/phase/completed_at só mudam dentro das funções controladas
-- (SECURITY DEFINER: current_user = retorna_migrator). UPDATE direto do
-- worker só devolve a solicitação a `pending` (processing->pending, ou
-- pending->pending no registro de erro transitório) — nunca conclui,
-- falha ou pula fase escondendo a solicitação do M8. A função da guarda
-- é SECURITY INVOKER de propósito: o current_user de quem executa o
-- UPDATE é o que distingue função controlada de SQL direto.
CREATE OR REPLACE FUNCTION app.erasure_requests_transition_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = app, pg_catalog
AS $$
BEGIN
  IF current_user = 'retorna_migrator' THEN
    RETURN NEW;
  END IF;
  IF NEW.phase IS DISTINCT FROM OLD.phase
     OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
     OR (NEW.status IS DISTINCT FROM OLD.status
         AND NOT (OLD.status = 'processing' AND NEW.status = 'pending')) THEN
    RAISE EXCEPTION
      'erasure_requests: transicao de status/phase recusada fora da funcao controlada'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erasure_requests_transition_guard() FROM PUBLIC;
--> statement-breakpoint
DROP TRIGGER IF EXISTS erasure_requests_transition_guard ON app.erasure_requests;
--> statement-breakpoint
CREATE TRIGGER erasure_requests_transition_guard
  BEFORE UPDATE ON app.erasure_requests
  FOR EACH ROW EXECUTE FUNCTION app.erasure_requests_transition_guard();
--> statement-breakpoint
-- Índice do predicado de staging da exclusão (contenção em normalized):
-- sem ele cada lote/recontagem do executor varre import_rows inteira
-- (benchmark T12 estourou o statement_timeout de 10 s já em 25 mil).
CREATE INDEX IF NOT EXISTS import_rows_normalized_gin_idx
  ON app.import_rows USING gin (normalized jsonb_path_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS import_rows_org_contact_idx
  ON app.import_rows (organization_id, contact_id);
--> statement-breakpoint
-- Índices das FKs SET NULL que apontam para import_rows: sem eles, cada
-- DELETE em lote de staging dispara 3 seq scans por linha nos triggers de
-- FK (timeline/observações/permissões) — medido no T12: ~2 s de um lote
-- de 5 mil só em triggers.
CREATE INDEX IF NOT EXISTS timeline_events_org_row_idx
  ON app.timeline_events (organization_id, import_row_id)
  WHERE import_row_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS field_observations_org_row_idx
  ON app.field_observations (organization_id, import_row_id)
  WHERE import_row_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS communication_permissions_org_row_idx
  ON app.communication_permissions (organization_id, import_row_id)
  WHERE import_row_id IS NOT NULL;
--> statement-breakpoint
-- Fase records: timeline_events, field_observations e
-- communication_permissions nasceram append-only (0007/0009: sem policy de
-- DELETE — no caminho síncrono quem apaga é o CASCADE do DELETE do
-- contato/canal). A exclusão assíncrona apaga em lotes ANTES do contato,
-- então precisa de policy de DELETE estreita: só o dono das funções
-- controladas (current_user = retorna_migrator dentro de SECURITY DEFINER,
-- mesmo padrão do branch de auditoria §2.7.1) e só na org do GUC. Nenhum
-- papel de execução ganha DELETE direto (grants inalterados).
DROP POLICY IF EXISTS timeline_events_async_erasure_delete ON app.timeline_events;
--> statement-breakpoint
CREATE POLICY timeline_events_async_erasure_delete ON app.timeline_events
  FOR DELETE TO retorna_migrator
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY IF EXISTS field_observations_async_erasure_delete
  ON app.field_observations;
--> statement-breakpoint
CREATE POLICY field_observations_async_erasure_delete
  ON app.field_observations
  FOR DELETE TO retorna_migrator
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY IF EXISTS communication_permissions_async_erasure_delete
  ON app.communication_permissions;
--> statement-breakpoint
CREATE POLICY communication_permissions_async_erasure_delete
  ON app.communication_permissions
  FOR DELETE TO retorna_migrator
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Registro derivado de descoberta (padrão 0023): ops, RLS ENABLE sem FORCE
-- + policy como defesa em profundidade; nenhum DML direto a app/worker.
ALTER TABLE ops.pending_erasure_orgs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS pending_erasure_orgs_select ON ops.pending_erasure_orgs;
--> statement-breakpoint
CREATE POLICY pending_erasure_orgs_select ON ops.pending_erasure_orgs FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
REVOKE ALL ON ops.pending_erasure_orgs FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ops.pending_erasure_orgs FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
-- Descoberta sem GUC e sem PII (padrão list_pending_purge_orgs, 0023).
CREATE OR REPLACE FUNCTION app.list_pending_erasure_orgs()
RETURNS TABLE (organization_id uuid, oldest_pending_at timestamptz, pending_requests int)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
  SELECT p.organization_id, p.oldest_pending_at, p.pending_requests
    FROM ops.pending_erasure_orgs p
   ORDER BY p.oldest_pending_at, p.organization_id;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.list_pending_erasure_orgs() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.list_pending_erasure_orgs() TO retorna_worker;
--> statement-breakpoint
-- Manutenção do registro por recompute (padrão refresh_pending_purge_org):
-- deriva a org do GUC, trava consultiva por org por último, recomputa sob
-- FORCE RLS com filtro explícito. Chamada na mesma transação que cria
-- (app), conclui/falha (funções de fase, encadeadas como dona) ou recoloca
-- em pending (worker) uma solicitação — falha aborta tudo (fail-closed).
CREATE OR REPLACE FUNCTION app.refresh_pending_erasure_org()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_org uuid;
  v_count int := 0;
  v_oldest timestamptz;
BEGIN
  v_org := app.current_organization_id();
  PERFORM pg_advisory_xact_lock(hashtext('pending_erasure_org:' || v_org::text));
  SELECT COUNT(*)::int, MIN(created_at) INTO v_count, v_oldest
    FROM app.erasure_requests
   WHERE status IN ('pending', 'processing') AND organization_id = v_org;
  IF v_count > 0 THEN
    INSERT INTO ops.pending_erasure_orgs
      (organization_id, oldest_pending_at, pending_requests, updated_at)
    VALUES (v_org, v_oldest, v_count, now())
    ON CONFLICT (organization_id) DO UPDATE
      SET oldest_pending_at = EXCLUDED.oldest_pending_at,
          pending_requests = EXCLUDED.pending_requests,
          updated_at = EXCLUDED.updated_at;
    RETURN jsonb_build_object('outcome', 'refreshed', 'organization_id', v_org,
      'pending_requests', v_count, 'oldest_pending_at', v_oldest);
  ELSE
    DELETE FROM ops.pending_erasure_orgs WHERE organization_id = v_org;
    RETURN jsonb_build_object('outcome', 'cleared', 'organization_id', v_org,
      'pending_requests', 0, 'oldest_pending_at', null);
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.refresh_pending_erasure_org() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.refresh_pending_erasure_org() TO retorna_app, retorna_worker;
--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- Funções controladas do executor (§2.6.1, padrão record_gate_purge_intent):
-- SECURITY DEFINER, SET search_path = app, pg_catalog, sem SQL dinâmico,
-- recusa é desfecho jsonb sem efeito parcial, EXECUTE só retorna_worker
-- (helpers internos: EXECUTE de nenhum papel de execução — só a dona, via
-- encadeamento SECURITY DEFINER). Recebem só identificadores (request_id e,
-- quando necessário, o lote); tudo o resto é derivado da solicitação.
-- Exceções documentadas: async_erasure_refresh_identities e
-- async_erasure_merge_purge_jobs recebem dados que o banco não pode derivar
-- (HMACs — a chave nunca sai do servidor; descoberta em `raw` — normalização
-- em TS) e os validam internamente contra o snapshot/org antes de gravar.
-- ---------------------------------------------------------------------------

-- Helper interno: valida contexto/solicitação/fase e trava a linha.
-- Retorna o jsonb de recusa, ou NULL quando a fase pode prosseguir.
CREATE OR REPLACE FUNCTION app.erasure_async_lock_request(
  p_request_id uuid, p_expected_phase text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_ctx uuid;
  v_org uuid;
  v_status text;
  v_phase text;
BEGIN
  -- Sem contexto de tenant, current_organization_id() lança (fail-closed),
  -- antes de qualquer leitura ou escrita (padrão F1, T-M1-24).
  v_ctx := app.current_organization_id();
  -- Sob FORCE RLS, solicitação de outra org é indistinguível de
  -- inexistente (mesmo padrão de F1/D12).
  SELECT organization_id, status, phase INTO v_org, v_status, v_phase
    FROM app.erasure_requests WHERE id = p_request_id FOR UPDATE;
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused_request_not_found', 'sqlstate', 'P0002');
  END IF;
  IF v_org IS DISTINCT FROM v_ctx THEN
    RETURN jsonb_build_object('outcome', 'refused_wrong_organization', 'sqlstate', '42501');
  END IF;
  IF v_status NOT IN ('pending', 'processing') THEN
    RETURN jsonb_build_object('outcome', 'refused_not_active', 'status', v_status);
  END IF;
  IF v_phase <> p_expected_phase THEN
    RETURN jsonb_build_object('outcome', 'refused_wrong_phase', 'phase', v_phase);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erasure_async_lock_request(uuid, text) FROM PUBLIC;
--> statement-breakpoint
-- Helper interno: união das identidades gravadas na solicitação com as
-- atuais do contato (dados chegados na janela entram no escopo das fases).
CREATE OR REPLACE FUNCTION app.erasure_async_identity_arrays(
  p_contact_id uuid, p_identities jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_emails text[];
  v_phones text[];
  v_ref_ds text[];
  v_ref_id text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT e ORDER BY e), '{}') INTO v_emails FROM (
    SELECT jsonb_array_elements_text(coalesce(p_identities->'emails', '[]'::jsonb)) AS e
    UNION ALL
    SELECT value_normalized FROM app.contact_channels
     WHERE contact_id = p_contact_id AND channel = 'email'
  ) s;
  SELECT coalesce(array_agg(DISTINCT p ORDER BY p), '{}') INTO v_phones FROM (
    SELECT jsonb_array_elements_text(coalesce(p_identities->'phones', '[]'::jsonb)) AS p
    UNION ALL
    SELECT value_normalized FROM app.contact_channels
     WHERE contact_id = p_contact_id AND channel <> 'email'
  ) s;
  SELECT coalesce(array_agg(ds ORDER BY ds, eid), '{}'),
         coalesce(array_agg(eid ORDER BY ds, eid), '{}')
    INTO v_ref_ds, v_ref_id FROM (
    SELECT DISTINCT ds, eid FROM (
      SELECT e->>'dataSourceId' AS ds, e->>'externalId' AS eid
        FROM jsonb_array_elements(coalesce(p_identities->'externalRefs', '[]'::jsonb)) AS e
      UNION ALL
      SELECT data_source_id::text, external_id FROM app.external_refs
       WHERE contact_id = p_contact_id AND entity_type = 'contact'
    ) u
  ) s;
  RETURN jsonb_build_object(
    'emails', to_jsonb(v_emails),
    'phones', to_jsonb(v_phones),
    'refDs', to_jsonb(v_ref_ds),
    'refIds', to_jsonb(v_ref_id),
    'externalRefs', coalesce((
      SELECT jsonb_agg(jsonb_build_object('dataSourceId', ds, 'externalId', eid)
                       ORDER BY ds, eid)
        FROM unnest(v_ref_ds, v_ref_id) AS x(ds, eid)), '[]'::jsonb));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erasure_async_identity_arrays(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
-- Helper interno: locks consultivos de identidade (formato e ordem
-- lexicográfica B2, os mesmos da consolidação e da 0019).
CREATE OR REPLACE FUNCTION app.erasure_async_identity_locks(
  p_contact_id uuid, p_identities jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_arrays jsonb := app.erasure_async_identity_arrays(p_contact_id, p_identities);
  v_key text;
  v_keys text[];
BEGIN
  SELECT array_agg(k ORDER BY k) INTO v_keys FROM (
    SELECT 'email:' || e AS k
      FROM jsonb_array_elements_text(v_arrays->'emails') AS e
    UNION ALL
    SELECT 'phone:' || p
      FROM jsonb_array_elements_text(v_arrays->'phones') AS p
    UNION ALL
    SELECT 'ext:' || ds || ':' || eid
      FROM unnest(
        ARRAY(SELECT jsonb_array_elements_text(v_arrays->'refDs')),
        ARRAY(SELECT jsonb_array_elements_text(v_arrays->'refIds'))) AS x(ds, eid)
  ) s;
  IF v_keys IS NOT NULL THEN
    FOREACH v_key IN ARRAY v_keys LOOP
      PERFORM pg_advisory_xact_lock(hashtext('import:' || v_key));
    END LOOP;
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erasure_async_identity_locks(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
-- Helper interno: contagens com EXATAMENTE a definição da pré-contagem da
-- 0019 (mesmos predicados), sobre a união de identidades gravadas + atuais.
-- É a re-contagem de fechamento (§2.3.5) e o critério de avanço das fases.
CREATE OR REPLACE FUNCTION app.erasure_async_counts(
  p_contact_id uuid, p_identities jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_arrays jsonb := app.erasure_async_identity_arrays(p_contact_id, p_identities);
  v_emails text[] := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'emails'));
  v_phones text[] := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'phones'));
  v_ref_ds text[] := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'refDs'));
  v_ref_id text[] := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'refIds'));
  v_channels int;
  v_permissions int;
  v_timeline int;
  v_observations int;
  v_refs int;
  v_detached int;
  v_anonymized int;
  v_staging int;
BEGIN
  SELECT count(*)::int INTO v_channels
    FROM app.contact_channels WHERE contact_id = p_contact_id;
  SELECT count(*)::int INTO v_permissions FROM app.communication_permissions p
   WHERE p.contact_channel_id IN
     (SELECT id FROM app.contact_channels WHERE contact_id = p_contact_id);
  SELECT count(*)::int INTO v_timeline
    FROM app.timeline_events WHERE contact_id = p_contact_id;
  SELECT count(*)::int INTO v_observations
    FROM app.field_observations WHERE contact_id = p_contact_id;
  SELECT count(*)::int INTO v_refs FROM app.external_refs
   WHERE contact_id = p_contact_id AND entity_type = 'contact';
  SELECT count(*)::int INTO v_detached FROM app.deals
   WHERE contact_id = p_contact_id AND company_id IS NOT NULL;
  SELECT count(*)::int INTO v_anonymized FROM app.deals
   WHERE contact_id = p_contact_id AND company_id IS NULL;
  -- Predicado de staging com a MESMA definição da 0019, escrito como
  -- contenção do documento inteiro (equivalente: emails contém e <=>
  -- normalized @> {"identity":{"emails":[e]}}) para usar o índice GIN
  -- import_rows_normalized_gin_idx — sem ele, cada lote/recontagem varre
  -- a tabela inteira e estoura o statement_timeout em volume (T12).
  SELECT count(*)::int INTO v_staging FROM app.import_rows r
   WHERE r.contact_id = p_contact_id OR (r.normalized IS NOT NULL AND (
     EXISTS (SELECT 1 FROM unnest(v_emails) AS e WHERE
       r.normalized @> jsonb_build_object('identity',
         jsonb_build_object('emails', jsonb_build_array(e)))
       OR r.normalized @> jsonb_build_object('activity',
         jsonb_build_object('contactRef',
           jsonb_build_object('emails', jsonb_build_array(e)))))
     OR EXISTS (SELECT 1 FROM unnest(v_phones) AS p WHERE
       r.normalized @> jsonb_build_object('identity',
         jsonb_build_object('phones', jsonb_build_array(p)))
       OR r.normalized @> jsonb_build_object('activity',
         jsonb_build_object('contactRef',
           jsonb_build_object('phones', jsonb_build_array(p)))))
     OR EXISTS (SELECT 1 FROM unnest(v_ref_ds, v_ref_id) AS x(ds, eid)
                  JOIN app.import_jobs j
                    ON j.id = r.import_job_id AND j.data_source_id = x.ds::uuid
                 WHERE r.normalized @> jsonb_build_object('identity',
                         jsonb_build_object('externalId', x.eid))
                    OR r.normalized @> jsonb_build_object('activity',
                         jsonb_build_object('contactRef',
                           jsonb_build_object('externalId', x.eid))))
   ));
  RETURN jsonb_build_object(
    'channels', v_channels,
    'permissions', v_permissions,
    'timelineEvents', v_timeline,
    'observations', v_observations,
    'externalRefs', v_refs,
    'dealsDetached', v_detached,
    'dealsAnonymized', v_anonymized,
    'stagingRows', v_staging);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erasure_async_counts(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
-- Helper interno: acumula deleted_counts[chave] += delta (só ROW_COUNT de
-- lotes executados; lote re-executado soma 0 — §2.5).
CREATE OR REPLACE FUNCTION app.erasure_async_bump_deleted(
  p_request_id uuid, p_key text, p_delta int)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
BEGIN
  IF p_delta = 0 THEN RETURN; END IF;
  UPDATE app.erasure_requests
     SET deleted_counts = jsonb_set(
           coalesce(deleted_counts, '{}'::jsonb), ARRAY[p_key],
           to_jsonb(coalesce((deleted_counts->>p_key)::int, 0) + p_delta)),
         updated_at = now()
   WHERE id = p_request_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erasure_async_bump_deleted(uuid, text, int) FROM PUBLIC;
--> statement-breakpoint
-- Helper interno: funde jobs de expurgo na solicitação (purge_job_ids +
-- purge_jobs). p_add_matched=true soma stagingRowsMatched (lotes apagados
-- pela fase staging); false usa o maior (descoberta de fechamento, que
-- conta linhas ainda presentes). Jobs fora da org da solicitação são
-- ignorados aqui — a validação de existência é de quem chama quando os
-- dados vêm do executor (merge_purge_jobs); os da fase staging vêm do
-- próprio DELETE.
CREATE OR REPLACE FUNCTION app.erasure_async_merge_jobs(
  p_request_id uuid, p_jobs jsonb, p_add_matched boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_req app.erasure_requests%ROWTYPE;
  v_job jsonb;
  v_entry jsonb;
  v_merged jsonb;
  v_found boolean;
BEGIN
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  v_merged := coalesce(v_req.purge_jobs, '[]'::jsonb);
  FOR v_job IN SELECT * FROM jsonb_array_elements(coalesce(p_jobs, '[]'::jsonb)) LOOP
    v_found := false;
    SELECT coalesce(jsonb_agg(
      CASE WHEN e->>'importJobId' = v_job->>'importJobId' THEN
        jsonb_build_object(
          'importJobId', e->>'importJobId',
          'stagingRowsMatched', CASE WHEN p_add_matched
            THEN coalesce((e->>'stagingRowsMatched')::int, 0)
                 + coalesce((v_job->>'stagingRowsMatched')::int, 0)
            ELSE greatest(coalesce((e->>'stagingRowsMatched')::int, 0),
                          coalesce((v_job->>'stagingRowsMatched')::int, 0)) END,
          'filesPresent', coalesce((e->>'filesPresent')::int, 0),
          'inconclusive', coalesce((e->>'inconclusive')::boolean, false)
                          OR coalesce((v_job->>'inconclusive')::boolean, false))
      ELSE e END), '[]'::jsonb),
      bool_or(e->>'importJobId' = v_job->>'importJobId')
      INTO v_merged, v_found
      FROM jsonb_array_elements(v_merged) AS e;
    IF NOT coalesce(v_found, false) THEN
      v_merged := v_merged || jsonb_build_array(jsonb_build_object(
        'importJobId', v_job->>'importJobId',
        'stagingRowsMatched', coalesce((v_job->>'stagingRowsMatched')::int, 0),
        'filesPresent', coalesce((v_job->>'filesPresent')::int, 0),
        'inconclusive', coalesce((v_job->>'inconclusive')::boolean, false)));
    END IF;
  END LOOP;
  UPDATE app.erasure_requests
     SET purge_jobs = v_merged,
         purge_job_ids = ARRAY(
           SELECT DISTINCT (e->>'importJobId')::uuid
             FROM jsonb_array_elements(v_merged) AS e),
         updated_at = now()
   WHERE id = p_request_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.erasure_async_merge_jobs(uuid, jsonb, boolean) FROM PUBLIC;
--> statement-breakpoint
-- Atualiza o snapshot de identidades/tuplas com as identidades ATUAIS do
-- contato (o executor, que tem o keyring, calcula os HMACs; o banco não
-- pode derivá-los — a chave nunca sai do servidor). Validação interna: o
-- conjunto (kind, origin, value) das tuplas deve ser EXATAMENTE o snapshot
-- atual do contato (mesma comparação da 0019); divergência é recusa sem
-- efeito. Só na fase suppressions, só com solicitação ativa da org.
CREATE OR REPLACE FUNCTION app.async_erasure_refresh_identities(
  p_request_id uuid, p_suppression_version text, p_tuples jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_snap_set jsonb;
  v_caller_set jsonb;
  v_arrays jsonb;
  v_merged_tuples jsonb;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'suppressions');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  IF p_suppression_version !~ '^v[0-9]+$'
     OR jsonb_typeof(p_tuples) <> 'array'
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_tuples) AS e
        WHERE e->>'kind' NOT IN ('email', 'phone', 'external_ref')
           OR coalesce(e->>'hmac', '') !~ '^[0-9a-f]{64}$'
           OR jsonb_typeof(coalesce(e->'allHmacs', '[]'::jsonb)) <> 'array'
           OR EXISTS (SELECT 1
                        FROM jsonb_array_elements_text(coalesce(e->'allHmacs', '[]'::jsonb)) AS h
                       WHERE h !~ '^[0-9a-f]{64}$')) THEN
    RETURN jsonb_build_object('outcome', 'refused_invalid_identities');
  END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  IF NOT EXISTS (SELECT 1 FROM app.contacts WHERE id = v_req.contact_id) THEN
    RETURN jsonb_build_object('outcome', 'refused_contact_not_found', 'sqlstate', 'P0002');
  END IF;
  SELECT jsonb_agg(x ORDER BY x) INTO v_snap_set FROM (
    SELECT DISTINCT jsonb_build_array('email', '', value_normalized) AS x
      FROM app.contact_channels
     WHERE contact_id = v_req.contact_id AND channel = 'email'
    UNION ALL
    SELECT DISTINCT jsonb_build_array('phone', '', value_normalized)
      FROM app.contact_channels
     WHERE contact_id = v_req.contact_id AND channel <> 'email'
    UNION ALL
    SELECT jsonb_build_array('external_ref', data_source_id::text, external_id)
      FROM app.external_refs
     WHERE contact_id = v_req.contact_id AND entity_type = 'contact'
  ) s;
  SELECT jsonb_agg(x ORDER BY x) INTO v_caller_set FROM (
    SELECT jsonb_build_array(e->>'kind', coalesce(e->>'origin', ''), e->>'value') AS x
      FROM jsonb_array_elements(p_tuples) AS e
  ) s;
  IF v_snap_set IS DISTINCT FROM v_caller_set THEN
    RETURN jsonb_build_object('outcome', 'refused_identity_mismatch');
  END IF;
  v_arrays := app.erasure_async_identity_arrays(v_req.contact_id, v_req.identities);
  -- Tuplas: as atuais substituem as de mesma identidade; as de identidades
  -- já removidas do contato permanecem (o block continua devido).
  SELECT coalesce(jsonb_agg(e), '[]'::jsonb) INTO v_merged_tuples FROM (
    SELECT e FROM jsonb_array_elements(coalesce(v_req.identities->'tuples', '[]'::jsonb)) AS e
     WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_tuples) AS n
        WHERE n->>'kind' = e->>'kind'
          AND coalesce(n->>'origin', '') = coalesce(e->>'origin', '')
          AND n->>'value' = e->>'value')
    UNION ALL
    SELECT e FROM jsonb_array_elements(p_tuples) AS e
  ) s;
  UPDATE app.erasure_requests
     SET identities = jsonb_build_object(
           'emails', v_arrays->'emails',
           'phones', v_arrays->'phones',
           'externalRefs', v_arrays->'externalRefs',
           'tuples', v_merged_tuples,
           'suppressionVersion', p_suppression_version),
         status = 'processing',
         updated_at = now()
   WHERE id = p_request_id;
  RETURN jsonb_build_object('outcome', 'identities_refreshed',
    'tuples', jsonb_array_length(v_merged_tuples));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_refresh_identities(uuid, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_refresh_identities(uuid, text, jsonb)
  TO retorna_worker;
--> statement-breakpoint
-- Fase 1 — suppressions: blocks erasure all/all para todas as tuplas do
-- snapshot (mesmo loop da 0019: block vigente dispensa inserção; só
-- reason='erasure' satisfaz). Antes de qualquer DELETE (§2.1 princípio 2).
CREATE OR REPLACE FUNCTION app.async_erasure_suppressions(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_arrays jsonb;
  v_ensured int := 0;
  v_t record;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'suppressions');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  IF NOT EXISTS (SELECT 1 FROM app.contacts WHERE id = v_req.contact_id) THEN
    RETURN jsonb_build_object('outcome', 'refused_contact_not_found', 'sqlstate', 'P0002');
  END IF;
  PERFORM app.erasure_async_identity_locks(v_req.contact_id, v_req.identities);
  -- Re-lê após os locks: o snapshot pode ter mudado entre a trava da
  -- solicitação e os locks de identidade.
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  IF coalesce(jsonb_array_length(v_req.identities->'tuples'), 0) = 0
     AND EXISTS (SELECT 1 FROM app.contact_channels WHERE contact_id = v_req.contact_id) THEN
    RETURN jsonb_build_object('outcome', 'refused_identities_missing');
  END IF;
  FOR v_t IN
    SELECT e->>'kind' AS kind, e->>'hmac' AS hmac,
           (SELECT array_agg(h ORDER BY h)
              FROM jsonb_array_elements_text(coalesce(e->'allHmacs', '[]'::jsonb)) AS h) AS allarr
      FROM jsonb_array_elements(coalesce(v_req.identities->'tuples', '[]'::jsonb)) AS e
  LOOP
    IF EXISTS (
      SELECT 1 FROM app.suppression_entries se
       WHERE se.organization_id = v_req.organization_id
         AND se.value_kind = v_t.kind AND se.effect = 'block'
         AND se.channel = 'all' AND se.purpose = 'all'
         AND se.reason = 'erasure'
         AND encode(se.value_hmac, 'hex') = ANY (v_t.allarr)
         AND NOT EXISTS (SELECT 1 FROM app.suppression_entries s2
                          WHERE s2.supersedes_id = se.id)
    ) THEN
      v_ensured := v_ensured + 1;
    ELSE
      INSERT INTO app.suppression_entries
        (organization_id, channel, purpose, value_kind, value_hmac, key_version,
         effect, reason, scope_justification, pending_review, source, created_by)
      VALUES
        (v_req.organization_id, 'all', 'all', v_t.kind, decode(v_t.hmac, 'hex'),
         v_req.identities->>'suppressionVersion',
         'block', 'erasure', 'Exclusão de contato (D12): alcance total do identificador.',
         false, 'contact_erasure', v_req.requested_by);
      v_ensured := v_ensured + 1;
    END IF;
  END LOOP;
  v_arrays := app.erasure_async_identity_arrays(v_req.contact_id, v_req.identities);
  UPDATE app.erasure_requests
     SET suppressions_ensured = v_ensured,
         identities = identities || jsonb_build_object(
           'emails', v_arrays->'emails',
           'phones', v_arrays->'phones',
           'externalRefs', v_arrays->'externalRefs'),
         phase = 'staging',
         status = 'processing',
         updated_at = now()
   WHERE id = p_request_id;
  RETURN jsonb_build_object('outcome', 'phase_completed', 'phase', 'suppressions',
    'nextPhase', 'staging', 'suppressionsEnsured', v_ensured);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_suppressions(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_suppressions(uuid) TO retorna_worker;
--> statement-breakpoint
-- Fase 2 — staging: DELETE em lote limitado, mesmo predicado da 0019 sobre
-- a união de identidades. Registra os jobs tocados (§2.7.2) e acumula
-- deleted_counts.stagingRows. Avança quando não resta linha casada.
CREATE OR REPLACE FUNCTION app.async_erasure_staging(
  p_request_id uuid, p_batch_size int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_arrays jsonb;
  v_emails text[];
  v_phones text[];
  v_ref_ds text[];
  v_ref_id text[];
  v_deleted int := 0;
  v_jobs jsonb := '[]'::jsonb;
  v_remaining int;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'staging');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 20000 THEN
    RETURN jsonb_build_object('outcome', 'refused_invalid_batch');
  END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  PERFORM app.erasure_async_identity_locks(v_req.contact_id, v_req.identities);
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  v_arrays := app.erasure_async_identity_arrays(v_req.contact_id, v_req.identities);
  v_emails := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'emails'));
  v_phones := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'phones'));
  v_ref_ds := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'refDs'));
  v_ref_id := ARRAY(SELECT jsonb_array_elements_text(v_arrays->'refIds'));
  WITH candidates AS (
    SELECT r.id FROM app.import_rows r
     WHERE r.organization_id = v_req.organization_id
       AND (r.contact_id = v_req.contact_id OR (r.normalized IS NOT NULL AND (
         EXISTS (SELECT 1 FROM unnest(v_emails) AS e WHERE
           r.normalized @> jsonb_build_object('identity',
             jsonb_build_object('emails', jsonb_build_array(e)))
           OR r.normalized @> jsonb_build_object('activity',
             jsonb_build_object('contactRef',
               jsonb_build_object('emails', jsonb_build_array(e)))))
         OR EXISTS (SELECT 1 FROM unnest(v_phones) AS p WHERE
           r.normalized @> jsonb_build_object('identity',
             jsonb_build_object('phones', jsonb_build_array(p)))
           OR r.normalized @> jsonb_build_object('activity',
             jsonb_build_object('contactRef',
               jsonb_build_object('phones', jsonb_build_array(p)))))
         OR EXISTS (SELECT 1 FROM unnest(v_ref_ds, v_ref_id) AS x(ds, eid)
                      JOIN app.import_jobs j
                        ON j.id = r.import_job_id AND j.data_source_id = x.ds::uuid
                     WHERE r.normalized @> jsonb_build_object('identity',
                             jsonb_build_object('externalId', x.eid))
                        OR r.normalized @> jsonb_build_object('activity',
                             jsonb_build_object('contactRef',
                               jsonb_build_object('externalId', x.eid))))
       )))
     -- Sem ORDER BY: o lote é arbitrário e o LIMIT pode parar cedo via
     -- índice; ordenar forçaria varrer todos os candidatos a cada lote.
     LIMIT p_batch_size
  ), del AS (
    -- IN (subquery) em vez de USING: o plano vira bitmap delete; o USING
    -- degenerava em nested loop por PK com filtro RLS linha a linha (T12).
    DELETE FROM app.import_rows r
     WHERE r.organization_id = v_req.organization_id
       AND r.id IN (SELECT id FROM candidates)
    RETURNING r.import_job_id
  )
  SELECT coalesce(sum(n), 0)::int,
         coalesce(jsonb_agg(jsonb_build_object(
           'importJobId', import_job_id, 'stagingRowsMatched', n,
           'filesPresent', 0, 'inconclusive', false)), '[]'::jsonb)
    INTO v_deleted, v_jobs
    FROM (SELECT import_job_id, count(*)::int AS n FROM del GROUP BY import_job_id) g;
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'stagingRows', v_deleted);
  IF v_deleted > 0 THEN
    PERFORM app.erasure_async_merge_jobs(p_request_id, v_jobs, true);
  END IF;
  -- Recontagem só quando o lote veio parcial (candidato a fim da fase):
  -- recontar a cada lote cheio custa uma varredura do restante inteiro
  -- por lote (T12). Lote cheio => remaining desconhecido (null), fase
  -- continua; o lote parcial reconta e decide o avanço com a definição
  -- completa (inclui linhas que só casam por identidade).
  IF v_deleted < p_batch_size THEN
    v_remaining := (app.erasure_async_counts(v_req.contact_id, v_req.identities)
                    ->>'stagingRows')::int;
  ELSE
    v_remaining := NULL;
  END IF;
  UPDATE app.erasure_requests
     SET phase = CASE WHEN v_remaining = 0 THEN 'deals' ELSE 'staging' END,
         status = 'processing', updated_at = now()
   WHERE id = p_request_id;
  RETURN jsonb_build_object('outcome', 'phase_completed', 'phase', 'staging',
    'nextPhase', CASE WHEN v_remaining = 0 THEN 'deals' ELSE 'staging' END,
    'deleted', v_deleted, 'remaining', v_remaining);
  -- remaining null = lote cheio, restante não recontado neste lote.
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_staging(uuid, int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_staging(uuid, int) TO retorna_worker;
--> statement-breakpoint
-- Fase 3 — deals (D-2): com empresa, desvínculo sanitizado; sem empresa,
-- marca anonymized_by_erasure + sanitização (a função da 0017 exige ator
-- user com auditoria prévia — inaplicável ao executor; aqui a transição é
-- inseparável da solicitação ativa revalidada, D-4/D-5). Lotes limitados.
CREATE OR REPLACE FUNCTION app.async_erasure_deals(
  p_request_id uuid, p_batch_size int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_detached int := 0;
  v_anonymized int := 0;
  v_counts jsonb;
  v_remaining int;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'deals');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 20000 THEN
    RETURN jsonb_build_object('outcome', 'refused_invalid_batch');
  END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  PERFORM app.erasure_async_identity_locks(v_req.contact_id, v_req.identities);
  WITH candidates AS (
    SELECT id FROM app.deals
     WHERE contact_id = v_req.contact_id AND company_id IS NOT NULL
     ORDER BY id LIMIT p_batch_size
  )
  UPDATE app.deals d
     SET contact_id = NULL, title = NULL, loss_reason_raw = NULL,
         raw = '{}'::jsonb, updated_at = now()
    FROM candidates c WHERE d.id = c.id;
  GET DIAGNOSTICS v_detached = ROW_COUNT;
  WITH candidates AS (
    SELECT id FROM app.deals
     WHERE contact_id = v_req.contact_id AND company_id IS NULL
     ORDER BY id LIMIT p_batch_size
  )
  UPDATE app.deals d
     SET contact_id = NULL, title = NULL, loss_reason_raw = NULL,
         raw = '{}'::jsonb, anonymized_by_erasure = true, updated_at = now()
    FROM candidates c WHERE d.id = c.id;
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'dealsDetached', v_detached);
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'dealsAnonymized', v_anonymized);
  v_counts := app.erasure_async_counts(v_req.contact_id, v_req.identities);
  v_remaining := (v_counts->>'dealsDetached')::int + (v_counts->>'dealsAnonymized')::int;
  UPDATE app.erasure_requests
     SET phase = CASE WHEN v_remaining = 0 THEN 'records' ELSE 'deals' END,
         status = 'processing', updated_at = now()
   WHERE id = p_request_id;
  RETURN jsonb_build_object('outcome', 'phase_completed', 'phase', 'deals',
    'nextPhase', CASE WHEN v_remaining = 0 THEN 'records' ELSE 'deals' END,
    'deleted', v_detached + v_anonymized,
    'dealsDetached', v_detached, 'dealsAnonymized', v_anonymized,
    'remaining', v_remaining);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_deals(uuid, int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_deals(uuid, int) TO retorna_worker;
--> statement-breakpoint
-- Fase 4 — records: permissões, timeline, observações, external_refs e
-- canais em lotes limitados (a cascata do DELETE final faria o mesmo; a
-- fase torna o fechamento barato e previsível — D-1). Permissões da
-- folha para a raiz e esgotadas antes dos canais (A-1/A-1b das
-- auditorias da PR #29, ver abaixo). Avança quando não resta registro
-- do contato.
CREATE OR REPLACE FUNCTION app.async_erasure_records(
  p_request_id uuid, p_batch_size int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_permissions int := 0;
  v_deleted_round int := 0;
  v_next_ids uuid[];
  v_round int;
  v_timeline int := 0;
  v_observations int := 0;
  v_refs int := 0;
  v_channels int := 0;
  v_counts jsonb;
  v_remaining int;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'records');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 20000 THEN
    RETURN jsonb_build_object('outcome', 'refused_invalid_batch');
  END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  PERFORM app.erasure_async_identity_locks(v_req.contact_id, v_req.identities);
  -- A-1 (auditorias da PR #29): a FK supersedes é NO ACTION e o histórico
  -- de permissões é cadeia — lote por id cortava a cadeia (apagava a
  -- substituída sem a substituta), violava a FK, rollback integral e
  -- retry infinito determinístico. Só folhas são apagadas (sem sucessora
  -- dentro do conjunto do contato), da folha para a raiz: a primeira
  -- volta encontra as folhas; as seguintes apagam as predecessoras das
  -- folhas recém-apagadas (que viram folhas — o índice one_successor
  -- garante sucessora única), sem revarrer o conjunto. O teto de voltas
  -- limita o tempo da chamada em cadeias muito longas; cada volta apaga
  -- ao menos uma folha, então há progresso a cada chamada.
  v_next_ids := NULL;
  FOR v_round IN 1..100 LOOP
    EXIT WHEN v_permissions >= p_batch_size;
    IF v_round = 1 THEN
      WITH candidates AS (
        SELECT p.id FROM app.communication_permissions p
          JOIN app.contact_channels c ON c.id = p.contact_channel_id
         WHERE c.contact_id = v_req.contact_id
           AND p.organization_id = v_req.organization_id
           AND NOT EXISTS (
             SELECT 1 FROM app.communication_permissions s
              WHERE s.organization_id = p.organization_id
                AND s.supersedes_id = p.id)
         LIMIT p_batch_size - v_permissions
      ), del AS (
        DELETE FROM app.communication_permissions p USING candidates c
         WHERE p.id = c.id
        RETURNING p.supersedes_id
      )
      SELECT count(*)::int,
             array_agg(supersedes_id) FILTER (WHERE supersedes_id IS NOT NULL)
        INTO v_deleted_round, v_next_ids
        FROM del;
    ELSE
      EXIT WHEN v_next_ids IS NULL;
      WITH del AS (
        DELETE FROM app.communication_permissions p
         WHERE p.organization_id = v_req.organization_id
           AND p.id = ANY (v_next_ids[1 : p_batch_size - v_permissions])
        RETURNING p.supersedes_id
      )
      SELECT count(*)::int,
             array_agg(supersedes_id) FILTER (WHERE supersedes_id IS NOT NULL)
        INTO v_deleted_round, v_next_ids
        FROM del;
    END IF;
    v_permissions := v_permissions + v_deleted_round;
    EXIT WHEN v_deleted_round = 0;
  END LOOP;
  WITH candidates AS (
    SELECT id FROM app.timeline_events
     WHERE contact_id = v_req.contact_id ORDER BY id LIMIT p_batch_size
  )
  DELETE FROM app.timeline_events t USING candidates c WHERE t.id = c.id;
  GET DIAGNOSTICS v_timeline = ROW_COUNT;
  WITH candidates AS (
    SELECT id FROM app.field_observations
     WHERE contact_id = v_req.contact_id ORDER BY id LIMIT p_batch_size
  )
  DELETE FROM app.field_observations o USING candidates c WHERE o.id = c.id;
  GET DIAGNOSTICS v_observations = ROW_COUNT;
  WITH candidates AS (
    SELECT id FROM app.external_refs
     WHERE contact_id = v_req.contact_id AND entity_type = 'contact'
     ORDER BY id LIMIT p_batch_size
  )
  DELETE FROM app.external_refs x USING candidates c WHERE x.id = c.id;
  GET DIAGNOSTICS v_refs = ROW_COUNT;
  -- A-1b (auditorias da PR #29): canais só depois de esgotar as
  -- permissões — apagar canal com permissão restante mataria permissões
  -- por ON DELETE CASCADE sem entrar em deleted_counts, e o evento
  -- contact.erased subcontaria. Sem permissão restante, nenhuma cascata
  -- acontece e as contagens são exatas em qualquer tamanho de lote.
  v_channels := 0;
  IF NOT EXISTS (
    SELECT 1 FROM app.communication_permissions p
      JOIN app.contact_channels c ON c.id = p.contact_channel_id
     WHERE c.contact_id = v_req.contact_id
       AND p.organization_id = v_req.organization_id
  ) THEN
    WITH candidates AS (
      SELECT id FROM app.contact_channels
       WHERE contact_id = v_req.contact_id ORDER BY id LIMIT p_batch_size
    )
    DELETE FROM app.contact_channels ch USING candidates c WHERE ch.id = c.id;
    GET DIAGNOSTICS v_channels = ROW_COUNT;
  END IF;
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'permissions', v_permissions);
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'timelineEvents', v_timeline);
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'observations', v_observations);
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'externalRefs', v_refs);
  PERFORM app.erasure_async_bump_deleted(p_request_id, 'channels', v_channels);
  v_counts := app.erasure_async_counts(v_req.contact_id, v_req.identities);
  v_remaining := (v_counts->>'channels')::int + (v_counts->>'permissions')::int
    + (v_counts->>'timelineEvents')::int + (v_counts->>'observations')::int
    + (v_counts->>'externalRefs')::int;
  UPDATE app.erasure_requests
     SET phase = CASE WHEN v_remaining = 0 THEN 'closing' ELSE 'records' END,
         status = 'processing', updated_at = now()
   WHERE id = p_request_id;
  RETURN jsonb_build_object('outcome', 'phase_completed', 'phase', 'records',
    'nextPhase', CASE WHEN v_remaining = 0 THEN 'closing' ELSE 'records' END,
    'deleted', v_permissions + v_timeline + v_observations + v_refs + v_channels,
    'remaining', v_remaining);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_records(uuid, int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_records(uuid, int) TO retorna_worker;
--> statement-breakpoint
-- Descoberta de fechamento (§2.3.2 fase 5): o executor re-executa
-- preReadPurgeJobs (passo 0 + rede SQL + passo 1 em TS — normalização de
-- `raw` não é derivável no banco) e funde os jobs encontrados. Validação
-- interna: só na fase closing, só jobs da org da solicitação, contagens
-- não-negativas; job de outra org/inexistente é recusa sem efeito.
CREATE OR REPLACE FUNCTION app.async_erasure_merge_purge_jobs(
  p_request_id uuid, p_jobs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'closing');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  IF jsonb_typeof(p_jobs) <> 'array' THEN
    RETURN jsonb_build_object('outcome', 'refused_invalid_jobs');
  END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_jobs) AS e
     WHERE coalesce((e->>'stagingRowsMatched')::int, -1) < 0
        OR NOT EXISTS (
          SELECT 1 FROM app.import_jobs j
           WHERE j.id = (e->>'importJobId')::uuid
             AND j.organization_id = v_req.organization_id)
  ) THEN
    RETURN jsonb_build_object('outcome', 'refused_invalid_jobs');
  END IF;
  PERFORM app.erasure_async_merge_jobs(p_request_id, p_jobs, false);
  UPDATE app.erasure_requests
     SET status = 'processing', updated_at = now()
   WHERE id = p_request_id;
  RETURN jsonb_build_object('outcome', 'purge_jobs_merged',
    'jobs', jsonb_array_length(p_jobs));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_merge_purge_jobs(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_merge_purge_jobs(uuid, jsonb) TO retorna_worker;
--> statement-breakpoint
-- Fase 5 — closing: re-contagem com a mesma definição da 0019. Zero avança
-- para finalize; divergência volta a suppressions (re-suprime identidades
-- novas e repete as fases) até o limite de voltas (D-9: 3); atingido o
-- limite, failed/closing_divergence, sem retry automático.
CREATE OR REPLACE FUNCTION app.async_erasure_closing(
  p_request_id uuid, p_max_rounds int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_counts jsonb;
  v_total int;
  v_rounds int;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'closing');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  IF p_max_rounds IS NULL OR p_max_rounds < 1 OR p_max_rounds > 10 THEN
    RETURN jsonb_build_object('outcome', 'refused_invalid_rounds');
  END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  PERFORM app.erasure_async_identity_locks(v_req.contact_id, v_req.identities);
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  v_counts := app.erasure_async_counts(v_req.contact_id, v_req.identities);
  v_total := (v_counts->>'channels')::int + (v_counts->>'permissions')::int
    + (v_counts->>'timelineEvents')::int + (v_counts->>'observations')::int
    + (v_counts->>'externalRefs')::int + (v_counts->>'dealsDetached')::int
    + (v_counts->>'dealsAnonymized')::int + (v_counts->>'stagingRows')::int;
  IF v_total = 0 THEN
    UPDATE app.erasure_requests
       SET phase = 'finalize', status = 'processing', updated_at = now()
     WHERE id = p_request_id;
    RETURN jsonb_build_object('outcome', 'phase_completed', 'phase', 'closing',
      'nextPhase', 'finalize', 'counts', v_counts,
      'closingRounds', v_req.closing_rounds);
  END IF;
  v_rounds := v_req.closing_rounds + 1;
  IF v_rounds >= p_max_rounds THEN
    UPDATE app.erasure_requests
       SET status = 'failed', last_error = 'closing_divergence',
           closing_rounds = v_rounds, completed_at = now(), updated_at = now()
     WHERE id = p_request_id;
    PERFORM app.refresh_pending_erasure_org();
    RETURN jsonb_build_object('outcome', 'failed', 'phase', 'closing',
      'lastError', 'closing_divergence', 'counts', v_counts,
      'closingRounds', v_rounds);
  END IF;
  UPDATE app.erasure_requests
     SET phase = 'suppressions', status = 'processing',
         closing_rounds = v_rounds, updated_at = now()
   WHERE id = p_request_id;
  RETURN jsonb_build_object('outcome', 'closing_divergence', 'phase', 'closing',
    'nextPhase', 'suppressions', 'counts', v_counts, 'closingRounds', v_rounds);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_closing(uuid, int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_closing(uuid, int) TO retorna_worker;
--> statement-breakpoint
-- Auditoria da conclusão (D-4 opção (a)): branch estreita na policy de
-- INSERT — contact.erased com ator system só pela dona da função
-- (retorna_migrator), o canal de record_async_erasure_audit. Nenhum papel
-- de execução ganha INSERT direto do evento (0018 preservada).
DROP POLICY audit_log_insert ON app.audit_log;
--> statement-breakpoint
CREATE POLICY audit_log_insert ON app.audit_log FOR INSERT
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND (
      (actor_type = 'user' AND actor_id = app.current_user_id()
        AND current_user = 'retorna_app' AND action <> 'contact.erased')
      OR (actor_type = 'system' AND current_user = 'retorna_worker'
        AND action <> 'contact.erased')
      OR (action = 'contact.erased' AND actor_type = 'user'
        AND actor_id = app.current_user_id() AND current_user = 'retorna_migrator')
      OR (action = 'contact.erased' AND actor_type = 'system'
        AND actor_id IS NULL AND current_user = 'retorna_migrator')
    )
  );
--> statement-breakpoint
-- Evento contact.erased da conclusão assíncrona (§2.7.1): deriva tudo da
-- solicitação (motivo, requestRef, contagens ACUMULADAS, suppressions),
-- ator system, metadata com requestedBy + asyncRequestId. Chamada dentro
-- da transação de fechamento, antes do DELETE do contato. Recusa é
-- desfecho sem efeito.
CREATE OR REPLACE FUNCTION app.record_async_erasure_audit(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_counts jsonb;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'finalize');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  IF NOT EXISTS (SELECT 1 FROM app.contacts
                  WHERE id = v_req.contact_id
                    AND organization_id = v_req.organization_id) THEN
    RETURN jsonb_build_object('outcome', 'refused_contact_not_found', 'sqlstate', 'P0002');
  END IF;
  IF EXISTS (SELECT 1 FROM app.audit_log
              WHERE organization_id = v_req.organization_id
                AND action = 'contact.erased' AND entity_type = 'contact'
                AND entity_id = v_req.contact_id::text) THEN
    RETURN jsonb_build_object('outcome', 'refused_audit_exists');
  END IF;
  v_counts := jsonb_build_object(
    'channels', coalesce((v_req.deleted_counts->>'channels')::int, 0),
    'permissions', coalesce((v_req.deleted_counts->>'permissions')::int, 0),
    'timelineEvents', coalesce((v_req.deleted_counts->>'timelineEvents')::int, 0),
    'observations', coalesce((v_req.deleted_counts->>'observations')::int, 0),
    'externalRefs', coalesce((v_req.deleted_counts->>'externalRefs')::int, 0),
    'dealsDetached', coalesce((v_req.deleted_counts->>'dealsDetached')::int, 0),
    'dealsAnonymized', coalesce((v_req.deleted_counts->>'dealsAnonymized')::int, 0),
    'stagingRows', coalesce((v_req.deleted_counts->>'stagingRows')::int, 0));
  INSERT INTO app.audit_log
    (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_req.organization_id, 'system', NULL, 'contact.erased', 'contact',
    v_req.contact_id::text,
    jsonb_build_object(
      'reasonCode', v_req.reason_code,
      'counts', v_counts,
      'suppressionsEnsured', v_req.suppressions_ensured,
      'requestedBy', v_req.requested_by,
      'asyncRequestId', v_req.id
    ) || CASE WHEN v_req.request_ref IS NOT NULL
              THEN jsonb_build_object('requestRef', v_req.request_ref)
              ELSE '{}'::jsonb END
  );
  RETURN jsonb_build_object('outcome', 'audit_recorded');
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.record_async_erasure_audit(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.record_async_erasure_audit(uuid) TO retorna_worker;
--> statement-breakpoint
-- Fase 6 — finalize (fechamento, UMA transação): revalida a re-contagem
-- (divergência volta a closing, sem efeito), grava o evento, apaga o
-- contato (cascatas removem o resto), cria as intenções file_purge
-- source='erasure' (regra W1, §2.7.2), limpa as identidades gravadas,
-- transita para completed e mantém os registros de descoberta. Rollback
-- integral em qualquer falha: sem contato apagado sem intenção (M7).
CREATE OR REPLACE FUNCTION app.async_erasure_finalize(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_refusal jsonb;
  v_req app.erasure_requests%ROWTYPE;
  v_counts jsonb;
  v_total int;
  v_audit jsonb;
  v_job jsonb;
  v_intents int := 0;
  v_inserted boolean;
BEGIN
  v_refusal := app.erasure_async_lock_request(p_request_id, 'finalize');
  IF v_refusal IS NOT NULL THEN RETURN v_refusal; END IF;
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  PERFORM app.erasure_async_identity_locks(v_req.contact_id, v_req.identities);
  SELECT * INTO v_req FROM app.erasure_requests WHERE id = p_request_id;
  v_counts := app.erasure_async_counts(v_req.contact_id, v_req.identities);
  v_total := (v_counts->>'channels')::int + (v_counts->>'permissions')::int
    + (v_counts->>'timelineEvents')::int + (v_counts->>'observations')::int
    + (v_counts->>'externalRefs')::int + (v_counts->>'dealsDetached')::int
    + (v_counts->>'dealsAnonymized')::int + (v_counts->>'stagingRows')::int;
  IF v_total > 0 THEN
    UPDATE app.erasure_requests
       SET phase = 'closing', status = 'processing', updated_at = now()
     WHERE id = p_request_id;
    RETURN jsonb_build_object('outcome', 'closing_divergence', 'phase', 'finalize',
      'nextPhase', 'closing', 'counts', v_counts);
  END IF;
  v_audit := app.record_async_erasure_audit(p_request_id);
  IF v_audit->>'outcome' <> 'audit_recorded' THEN
    RETURN v_audit;
  END IF;
  DELETE FROM app.contacts WHERE id = v_req.contact_id;
  FOR v_job IN
    SELECT e FROM jsonb_array_elements(coalesce(v_req.purge_jobs, '[]'::jsonb)) AS e
  LOOP
    INSERT INTO app.file_purge_intents
      (organization_id, import_job_id, erased_contact_id, request_ref,
       source, status, staging_rows_matched, files_present, inconclusive)
    VALUES (
      v_req.organization_id, (v_job->>'importJobId')::uuid, v_req.contact_id,
      v_req.request_ref, 'erasure', 'pending',
      coalesce((v_job->>'stagingRowsMatched')::int, 0),
      (SELECT count(*)::int FROM app.import_files f
        WHERE f.import_job_id = (v_job->>'importJobId')::uuid),
      coalesce((v_job->>'inconclusive')::boolean, false))
    ON CONFLICT DO NOTHING
    RETURNING true INTO v_inserted;
    IF coalesce(v_inserted, false) THEN v_intents := v_intents + 1; END IF;
    v_inserted := false;
  END LOOP;
  IF coalesce(array_length(v_req.purge_job_ids, 1), 0) > 0 THEN
    PERFORM app.refresh_pending_purge_org();
  END IF;
  UPDATE app.erasure_requests
     SET status = 'completed', completed_at = now(), last_error = NULL,
         identities = '{}'::jsonb, updated_at = now()
   WHERE id = p_request_id;
  PERFORM app.refresh_pending_erasure_org();
  RETURN jsonb_build_object('outcome', 'completed', 'phase', 'finalize',
    'contactId', v_req.contact_id, 'intentsCreated', v_intents,
    'purgeJobIds', to_jsonb(coalesce(v_req.purge_job_ids, '{}'::uuid[])));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_finalize(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_finalize(uuid) TO retorna_worker;
--> statement-breakpoint
-- Intervenção manual (D-9): recoloca solicitação failed em pending
-- (recomeça de suppressions, voltas zeradas). Só via CLI do operador.
CREATE OR REPLACE FUNCTION app.async_erasure_requeue(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_ctx uuid;
  v_org uuid;
  v_status text;
BEGIN
  v_ctx := app.current_organization_id();
  SELECT organization_id, status INTO v_org, v_status
    FROM app.erasure_requests WHERE id = p_request_id FOR UPDATE;
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused_request_not_found', 'sqlstate', 'P0002');
  END IF;
  IF v_org IS DISTINCT FROM v_ctx THEN
    RETURN jsonb_build_object('outcome', 'refused_wrong_organization', 'sqlstate', '42501');
  END IF;
  IF v_status <> 'failed' THEN
    RETURN jsonb_build_object('outcome', 'refused_not_failed', 'status', v_status);
  END IF;
  UPDATE app.erasure_requests
     SET status = 'pending', phase = 'suppressions', closing_rounds = 0,
         last_error = NULL, completed_at = NULL, updated_at = now()
   WHERE id = p_request_id;
  PERFORM app.refresh_pending_erasure_org();
  RETURN jsonb_build_object('outcome', 'requeued');
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.async_erasure_requeue(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.async_erasure_requeue(uuid) TO retorna_worker;
