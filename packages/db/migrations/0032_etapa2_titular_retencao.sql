-- 2.7c-4 (porta do titular + raw restrito + retenção parametrizada).
-- 1) Auditoria da exportação: ação `contact.exported` na allowlist de
--    metadata (espelho de packages/core/src/audit) — só contagens.
-- 2) Scrub do legado: valores de colunas classificadas `restricted` ou
--    `sensitive` nas declarações de importação saem de `contacts.raw` e
--    `timeline_events.raw` (D13: restrito não permanece no canônico; o
--    código novo nem grava). Staging (`import_rows`) não é tocado aqui:
--    é a evidência separada, expurgável pelo prazo de importação.
-- 3) Retenção executável parametrizada (PD-13 aberto): funções com prazo
--    explícito obrigatório, executáveis só pelo worker. Nenhum prazo
--    embutido e nenhum agendamento novo — quem chama é o varredor do
--    worker somente quando a env do prazo está definida.
-- nunca telefone, corpo da mensagem ou destino.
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
    WHEN 'contact.exported' THEN ARRAY['channelCount', 'permissionCount']
    WHEN 'contact.erased' THEN ARRAY['reasonCode', 'counts', 'suppressionsEnsured', 'requestRef', 'requestedBy', 'asyncRequestId']
    WHEN 'whatsapp_approach.started' THEN ARRAY['listId', 'contactId']
    WHEN 'whatsapp_message.blocked' THEN ARRAY['block', 'eligibilityResult', 'eligibilityReason']
    WHEN 'whatsapp_message.attempted' THEN ARRAY['cadenceStep', 'provider', 'eligibilityResult', 'eligibilityReason', 'rulesVersion']
    WHEN 'whatsapp_message.sent' THEN ARRAY['cadenceStep', 'provider']
    WHEN 'whatsapp_message.failed' THEN ARRAY['cadenceStep', 'provider', 'failureReason']
    WHEN 'whatsapp_approach.handed_off' THEN ARRAY['listId', 'contactId']
    WHEN 'whatsapp_message.received' THEN ARRAY['provider', 'signal']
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
-- Policies temporárias SÓ do migrador para o scrub cross-org (FORCE RLS
-- barraria o UPDATE sem contexto); removidas nesta mesma migration.
CREATE POLICY contacts_migrator_scrub ON app.contacts
  TO retorna_migrator USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY timeline_events_migrator_scrub ON app.timeline_events
  TO retorna_migrator USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY import_declarations_migrator_scrub ON app.import_declarations
  TO retorna_migrator USING (true) WITH CHECK (true);
--> statement-breakpoint
WITH restricted_keys AS (
  SELECT d.organization_id, k.key AS column_name
    FROM app.import_declarations d,
         jsonb_each_text(coalesce(d.column_map -> 'columns', '{}'::jsonb)) AS k
   WHERE k.value IN ('restricted', 'sensitive')
)
UPDATE app.contacts c
   SET raw = c.raw - rk.keys
  FROM (SELECT organization_id, array_agg(DISTINCT column_name) AS keys
          FROM restricted_keys GROUP BY organization_id) rk
 WHERE rk.organization_id = c.organization_id
   AND c.raw ?| rk.keys;
--> statement-breakpoint
WITH restricted_keys AS (
  SELECT d.organization_id, k.key AS column_name
    FROM app.import_declarations d,
         jsonb_each_text(coalesce(d.column_map -> 'columns', '{}'::jsonb)) AS k
   WHERE k.value IN ('restricted', 'sensitive')
)
UPDATE app.timeline_events t
   SET raw = t.raw - rk.keys
  FROM (SELECT organization_id, array_agg(DISTINCT column_name) AS keys
          FROM restricted_keys GROUP BY organization_id) rk
 WHERE rk.organization_id = t.organization_id
   AND t.raw ?| rk.keys;
--> statement-breakpoint
DROP POLICY contacts_migrator_scrub ON app.contacts;
--> statement-breakpoint
DROP POLICY timeline_events_migrator_scrub ON app.timeline_events;
--> statement-breakpoint
DROP POLICY import_declarations_migrator_scrub ON app.import_declarations;
--> statement-breakpoint
-- Policies estreitas do dono para as funções de retenção (padrão 0029):
-- o migrador só enxerga/altera o que a função pode expurgar — limpar
-- `raw` (nunca gravar outro valor) e apagar inbound antigo.
CREATE POLICY contacts_retention_select ON app.contacts FOR SELECT
  TO retorna_migrator
  USING (raw <> '{}'::jsonb
    AND current_setting('app.organization_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY timeline_events_retention_select ON app.timeline_events FOR SELECT
  TO retorna_migrator
  USING (raw <> '{}'::jsonb
    AND current_setting('app.organization_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY whatsapp_inbound_retention_select ON app.whatsapp_inbound_events FOR SELECT
  TO retorna_migrator
  USING (created_at < now() - interval '1 day'
    AND current_setting('app.organization_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
CREATE POLICY contacts_retention_update ON app.contacts FOR UPDATE
  TO retorna_migrator
  USING (raw <> '{}'::jsonb
    AND current_setting('app.organization_id', true) = '00000000-0000-0000-0000-000000000000')
  WITH CHECK (raw = '{}'::jsonb);
--> statement-breakpoint
CREATE POLICY timeline_events_retention_update ON app.timeline_events FOR UPDATE
  TO retorna_migrator
  USING (raw <> '{}'::jsonb
    AND current_setting('app.organization_id', true) = '00000000-0000-0000-0000-000000000000')
  WITH CHECK (raw = '{}'::jsonb);
--> statement-breakpoint
CREATE POLICY whatsapp_inbound_retention_delete ON app.whatsapp_inbound_events FOR DELETE
  TO retorna_migrator
  USING (created_at < now() - interval '1 day'
    AND current_setting('app.organization_id', true) = '00000000-0000-0000-0000-000000000000');
--> statement-breakpoint
-- Expurgo do `raw` canônico além do prazo explícito: o registro
-- canônico permanece; só o original bruto sai.
CREATE OR REPLACE FUNCTION app.purge_expired_raw(p_retention_days int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_contacts int := 0;
  v_timeline int := 0;
  v_prev text := current_setting('app.organization_id', true);
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 THEN
    RAISE EXCEPTION 'purge_expired_raw: prazo explicito obrigatorio (PD-13)'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.organization_id', '00000000-0000-0000-0000-000000000000', true);
  UPDATE app.contacts
     SET raw = '{}'::jsonb
   WHERE raw <> '{}'::jsonb
     AND created_at < now() - make_interval(days => p_retention_days);
  GET DIAGNOSTICS v_contacts = ROW_COUNT;
  UPDATE app.timeline_events
     SET raw = '{}'::jsonb
   WHERE raw <> '{}'::jsonb
     AND created_at < now() - make_interval(days => p_retention_days);
  GET DIAGNOSTICS v_timeline = ROW_COUNT;
  PERFORM set_config('app.organization_id', coalesce(v_prev, ''), true);
  RETURN jsonb_build_object('contactsCleared', v_contacts,
                            'timelineCleared', v_timeline,
                            'retentionDays', p_retention_days);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_expired_raw(int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_expired_raw(int) TO retorna_worker;
--> statement-breakpoint
-- Expurgo de eventos inbound não processados além do prazo explícito
-- (telefone/corpo aguardando o worker). Mensagens já processadas vivem
-- em whatsapp_messages (evidência da cadência) e não são tocadas aqui.
CREATE OR REPLACE FUNCTION app.purge_expired_inbound(p_retention_days int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_deleted int := 0;
  v_prev text := current_setting('app.organization_id', true);
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 THEN
    RAISE EXCEPTION 'purge_expired_inbound: prazo explicito obrigatorio (PD-13)'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.organization_id', '00000000-0000-0000-0000-000000000000', true);
  DELETE FROM app.whatsapp_inbound_events
   WHERE created_at < now() - make_interval(days => p_retention_days);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  PERFORM set_config('app.organization_id', coalesce(v_prev, ''), true);
  RETURN jsonb_build_object('deleted', v_deleted, 'retentionDays', p_retention_days);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_expired_inbound(int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_expired_inbound(int) TO retorna_worker;
