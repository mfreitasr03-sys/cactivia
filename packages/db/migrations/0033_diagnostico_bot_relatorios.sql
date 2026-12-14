-- Diagnóstico + bot + relatórios: plano de abordagem preparado pelo bot
-- (seleção dos melhores elegíveis + cadência de 3 ancorada no contexto),
-- aguardando aprovação humana da seleção e das mensagens. Envio desligado
-- nesta fatia: aprovado não dispara. Só retorna_app acessa (preparar,
-- aprovar, rejeitar pela web); worker e monitor sem acesso; sem DELETE.
CREATE TABLE "app"."diagnosis_plans" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "list_id" uuid NOT NULL,
  "status" text DEFAULT 'pending_approval' NOT NULL,
  "payload" jsonb NOT NULL,
  "created_by" uuid NOT NULL,
  "approved_by" uuid,
  "approved_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "diagnosis_plans_org_id" UNIQUE("organization_id","id"),
  CONSTRAINT "diagnosis_plans_status" CHECK ("status" in ('pending_approval', 'approved', 'rejected')),
  CONSTRAINT "diagnosis_plans_payload_object" CHECK (jsonb_typeof("payload") = 'object'),
  CONSTRAINT "diagnosis_plans_approval_coherence" CHECK (("status" = 'approved') = ("approved_at" is not null) AND ("approved_at" is null) = ("approved_by" is null))
);
--> statement-breakpoint
ALTER TABLE "app"."diagnosis_plans" ADD CONSTRAINT "diagnosis_plans_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app"."diagnosis_plans" ADD CONSTRAINT "diagnosis_plans_list_fk" FOREIGN KEY ("organization_id","list_id") REFERENCES "app"."recovery_lists"("organization_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "diagnosis_plans_list_idx" ON "app"."diagnosis_plans" USING btree ("organization_id","list_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE app.diagnosis_plans ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.diagnosis_plans FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY diagnosis_plans_select ON app.diagnosis_plans FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY diagnosis_plans_insert ON app.diagnosis_plans FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY diagnosis_plans_update ON app.diagnosis_plans FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
REVOKE ALL ON app.diagnosis_plans FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON app.diagnosis_plans TO retorna_app;
--> statement-breakpoint
-- Ações de auditoria do plano (espelho de packages/core/src/audit): só
-- listId e contagem — nunca nome, destino ou corpo de mensagem.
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
    WHEN 'diagnosis_plan.prepared' THEN ARRAY['listId', 'candidateCount']
    WHEN 'diagnosis_plan.approved' THEN ARRAY['listId', 'candidateCount']
    WHEN 'diagnosis_plan.rejected' THEN ARRAY['listId', 'candidateCount']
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
