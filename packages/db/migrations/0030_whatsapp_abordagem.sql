CREATE TABLE "app"."whatsapp_approaches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"contact_channel_id" uuid NOT NULL,
	"channel" text DEFAULT 'whatsapp' NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"qualification" text DEFAULT 'unknown' NOT NULL,
	"cadence_step" integer DEFAULT 0 NOT NULL,
	"created_by" uuid NOT NULL,
	"handed_off_by" uuid,
	"handed_off_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_approaches_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "whatsapp_approaches_candidate" UNIQUE("organization_id","list_id","contact_id","contact_channel_id"),
	CONSTRAINT "whatsapp_approaches_channel" CHECK ("app"."whatsapp_approaches"."channel" = 'whatsapp'),
	CONSTRAINT "whatsapp_approaches_status" CHECK ("app"."whatsapp_approaches"."status" in ('ready', 'blocked', 'sending', 'awaiting_reply', 'replied', 'handoff_ready', 'handed_off', 'not_interested', 'opted_out', 'cadence_exhausted', 'failed')),
	CONSTRAINT "whatsapp_approaches_qualification" CHECK ("app"."whatsapp_approaches"."qualification" in ('unknown', 'interested', 'not_interested', 'opted_out')),
	CONSTRAINT "whatsapp_approaches_cadence_step" CHECK ("app"."whatsapp_approaches"."cadence_step" between 0 and 3),
	CONSTRAINT "whatsapp_approaches_handoff_gate" CHECK (("app"."whatsapp_approaches"."status" in ('handoff_ready', 'handed_off')) = ("app"."whatsapp_approaches"."qualification" = 'interested')
        AND ("app"."whatsapp_approaches"."handed_off_at" is null) = ("app"."whatsapp_approaches"."handed_off_by" is null)
        AND ("app"."whatsapp_approaches"."status" = 'handed_off') = ("app"."whatsapp_approaches"."handed_off_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."whatsapp_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"approach_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"cadence_step" integer,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"provider" text,
	"provider_message_id" text,
	"idempotency_key" text NOT NULL,
	"eligibility" jsonb,
	"interest_signal" text,
	"failure_reason" text,
	"created_by" uuid,
	"sent_at" timestamp with time zone,
	"received_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_messages_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "whatsapp_messages_idempotency" UNIQUE("organization_id","idempotency_key"),
	CONSTRAINT "whatsapp_messages_direction" CHECK ("app"."whatsapp_messages"."direction" in ('outbound', 'inbound')),
	CONSTRAINT "whatsapp_messages_status" CHECK ("app"."whatsapp_messages"."status" in ('blocked', 'queued', 'sent', 'delivered', 'read', 'received', 'failed')),
	CONSTRAINT "whatsapp_messages_body_len" CHECK (char_length(btrim("app"."whatsapp_messages"."body")) between 1 and 4096),
	CONSTRAINT "whatsapp_messages_cadence_step" CHECK ("app"."whatsapp_messages"."cadence_step" is null or "app"."whatsapp_messages"."cadence_step" between 1 and 3),
	CONSTRAINT "whatsapp_messages_signal" CHECK ("app"."whatsapp_messages"."interest_signal" is null or "app"."whatsapp_messages"."interest_signal" in ('interested', 'not_interested', 'opted_out', 'unknown')),
	CONSTRAINT "whatsapp_messages_direction_shape" CHECK (("app"."whatsapp_messages"."direction" = 'outbound') = ("app"."whatsapp_messages"."cadence_step" is not null)
        AND ("app"."whatsapp_messages"."direction" = 'inbound') = ("app"."whatsapp_messages"."received_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."whatsapp_approaches" ADD CONSTRAINT "whatsapp_approaches_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."whatsapp_approaches" ADD CONSTRAINT "whatsapp_approaches_list_fk" FOREIGN KEY ("organization_id","list_id") REFERENCES "app"."recovery_lists"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."whatsapp_approaches" ADD CONSTRAINT "whatsapp_approaches_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."whatsapp_approaches" ADD CONSTRAINT "whatsapp_approaches_channel_fk" FOREIGN KEY ("organization_id","contact_id","contact_channel_id","channel") REFERENCES "app"."contact_channels"("organization_id","contact_id","id","channel") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_approach_fk" FOREIGN KEY ("organization_id","approach_id") REFERENCES "app"."whatsapp_approaches"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "whatsapp_approaches_org_status_idx" ON "app"."whatsapp_approaches" USING btree ("organization_id","status","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "whatsapp_messages_approach_idx" ON "app"."whatsapp_messages" USING btree ("organization_id","approach_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_messages_provider_id" ON "app"."whatsapp_messages" USING btree ("organization_id","provider","provider_message_id") WHERE "app"."whatsapp_messages"."provider_message_id" is not null;--> statement-breakpoint
-- Fase WhatsApp — parte manual (RLS, policies, grants), padrão 0028.
-- retorna_app acessa pela tela/rotas; retorna_worker grava a resposta do
-- lead (webhook só enfileira; auditoria system e supressão de opt-out são
-- do papel worker). Monitor sem acesso. Sem DELETE: conversa e mensagens são
-- registro da abordagem (exclusão do titular apaga por cascata do contato).
ALTER TABLE app.whatsapp_approaches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.whatsapp_approaches FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.whatsapp_messages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.whatsapp_messages FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY whatsapp_approaches_select ON app.whatsapp_approaches FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY whatsapp_approaches_insert ON app.whatsapp_approaches FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY whatsapp_approaches_update ON app.whatsapp_approaches FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY whatsapp_messages_select ON app.whatsapp_messages FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY whatsapp_messages_insert ON app.whatsapp_messages FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY whatsapp_messages_update ON app.whatsapp_messages FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
REVOKE ALL ON app.whatsapp_approaches FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
REVOKE ALL ON app.whatsapp_messages FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON app.whatsapp_approaches TO retorna_app, retorna_worker;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON app.whatsapp_messages TO retorna_app, retorna_worker;
--> statement-breakpoint
-- Allowlist de metadata de auditoria (Pacote B, migration 0029) estendida
-- às ações da fase WhatsApp, espelho de packages/core/src/audit. Sem isto o
-- trigger recusaria toda auditoria da abordagem. Só ids, códigos e versões:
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
