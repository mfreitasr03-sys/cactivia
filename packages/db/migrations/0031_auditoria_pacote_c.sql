-- Pacote C (auditoria 2026-12-13): PII fora da fila inbound + cadência por lead.
CREATE TABLE "app"."whatsapp_inbound_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"phone" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_inbound_events_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "whatsapp_inbound_events_provider_id" UNIQUE("organization_id","provider","provider_message_id"),
	CONSTRAINT "whatsapp_inbound_events_body_len" CHECK (char_length(btrim("app"."whatsapp_inbound_events"."body")) between 1 and 4096),
	CONSTRAINT "whatsapp_inbound_events_phone_len" CHECK (char_length("app"."whatsapp_inbound_events"."phone") between 8 and 32),
	CONSTRAINT "whatsapp_inbound_events_provider_len" CHECK (char_length("app"."whatsapp_inbound_events"."provider") between 1 and 32 and char_length("app"."whatsapp_inbound_events"."provider_message_id") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "app"."whatsapp_inbound_events" ADD CONSTRAINT "whatsapp_inbound_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

--> statement-breakpoint
-- Parte manual (RLS, policies, grants), padrão 0030. Web (retorna_app) só
-- insere/lê o evento da própria organização; worker lê e APAGA após
-- processar (retenção mínima da PII). Monitor sem acesso.
ALTER TABLE app.whatsapp_inbound_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.whatsapp_inbound_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY whatsapp_inbound_events_select ON app.whatsapp_inbound_events FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY whatsapp_inbound_events_insert ON app.whatsapp_inbound_events FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY whatsapp_inbound_events_delete ON app.whatsapp_inbound_events FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
REVOKE ALL ON app.whatsapp_inbound_events FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
GRANT SELECT, INSERT ON app.whatsapp_inbound_events TO retorna_app;
--> statement-breakpoint
GRANT SELECT, DELETE ON app.whatsapp_inbound_events TO retorna_worker;
--> statement-breakpoint
-- Policies temporárias SÓ do migrador para a consolidação cross-org
-- (FORCE RLS + current_organization_id() sem contexto barraria o UPDATE);
-- removidas no fim desta migration, na mesma transação.
CREATE POLICY whatsapp_approaches_migrator_consolidate ON app.whatsapp_approaches
  TO retorna_migrator USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY whatsapp_messages_migrator_consolidate ON app.whatsapp_messages
  TO retorna_migrator USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Cadência por lead: consolida abordagens duplicadas do mesmo
-- contato+canal (listas diferentes) antes da unique nova. Mantém a de
-- maior passo (desempate: mais antiga), move as mensagens, soma os
-- passos consumidos (teto 3) e o estado mais terminal de qualquer
-- uma prevalece (precedência no UPDATE abaixo).
WITH ranked AS (
  SELECT id,
         first_value(id) OVER w AS keeper_id,
         row_number() OVER w AS rn
    FROM app.whatsapp_approaches
  WINDOW w AS (
    PARTITION BY organization_id, contact_id, contact_channel_id
    ORDER BY cadence_step DESC, created_at ASC, id ASC
  )
)
UPDATE app.whatsapp_messages m
   SET approach_id = r.keeper_id
  FROM ranked r
 WHERE m.approach_id = r.id AND r.rn > 1;
--> statement-breakpoint
WITH agg AS (
  SELECT organization_id, contact_id, contact_channel_id,
         LEAST(3, SUM(cadence_step))::int AS total_step,
         bool_or(status = 'handed_off') AS any_handed_off,
         bool_or(status = 'opted_out' OR qualification = 'opted_out') AS any_opted_out,
         bool_or(status = 'handoff_ready') AS any_handoff_ready,
         bool_or(status = 'not_interested' OR qualification = 'not_interested')
           AS any_not_interested,
         bool_or(status = 'replied') AS any_replied,
         (array_agg(handed_off_by ORDER BY handed_off_at DESC NULLS LAST))[1]
           AS handed_off_by,
         max(handed_off_at) AS handed_off_at
    FROM app.whatsapp_approaches
   GROUP BY organization_id, contact_id, contact_channel_id
  HAVING count(*) > 1
),
ranked AS (
  SELECT a.id,
         row_number() OVER (
           PARTITION BY a.organization_id, a.contact_id, a.contact_channel_id
           ORDER BY a.cadence_step DESC, a.created_at ASC, a.id ASC
         ) AS rn
    FROM app.whatsapp_approaches a
)
-- Precedência de estados na fusão (auditoria Pacote C): estado terminal
-- de qualquer duplicada vence o estado da mantida — nunca volta a
-- 'ready' quem já teve handoff, opt-out, interesse ou recusa em outra
-- lista. Ordem: handed_off > opted_out > handoff_ready >
-- not_interested > replied > cadence_exhausted (passos somados) >
-- estado da mantida. handed_off preserva by/at (check de handoff).
UPDATE app.whatsapp_approaches a
   SET cadence_step = agg.total_step,
       status = CASE
         WHEN agg.any_handed_off THEN 'handed_off'
         WHEN agg.any_opted_out THEN 'opted_out'
         WHEN agg.any_handoff_ready THEN 'handoff_ready'
         WHEN agg.any_not_interested THEN 'not_interested'
         WHEN agg.any_replied THEN 'replied'
         WHEN agg.total_step >= 3 AND a.status IN ('ready', 'awaiting_reply', 'failed', 'blocked')
           THEN 'cadence_exhausted'
         ELSE a.status
       END,
       qualification = CASE
         WHEN agg.any_handed_off THEN 'interested'
         WHEN agg.any_opted_out THEN 'opted_out'
         WHEN agg.any_handoff_ready THEN 'interested'
         WHEN agg.any_not_interested THEN 'not_interested'
         ELSE a.qualification
       END,
       handed_off_by = CASE WHEN agg.any_handed_off THEN agg.handed_off_by ELSE NULL END,
       handed_off_at = CASE WHEN agg.any_handed_off THEN agg.handed_off_at ELSE NULL END,
       updated_at = now()
  FROM agg, ranked r
 WHERE r.id = a.id AND r.rn = 1
   AND a.organization_id = agg.organization_id
   AND a.contact_id = agg.contact_id
   AND a.contact_channel_id = agg.contact_channel_id;
--> statement-breakpoint
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY organization_id, contact_id, contact_channel_id
           ORDER BY cadence_step DESC, created_at ASC, id ASC
         ) AS rn
    FROM app.whatsapp_approaches
)
DELETE FROM app.whatsapp_approaches a
 USING ranked r
 WHERE r.id = a.id AND r.rn > 1;
--> statement-breakpoint
DROP POLICY whatsapp_approaches_migrator_consolidate ON app.whatsapp_approaches;
--> statement-breakpoint
DROP POLICY whatsapp_messages_migrator_consolidate ON app.whatsapp_messages;
--> statement-breakpoint
ALTER TABLE "app"."whatsapp_approaches" DROP CONSTRAINT "whatsapp_approaches_candidate";
--> statement-breakpoint
ALTER TABLE "app"."whatsapp_approaches" ADD CONSTRAINT "whatsapp_approaches_lead" UNIQUE("organization_id","contact_id","contact_channel_id");--> statement-breakpoint
-- Expurgo de PII staged por idade (auditoria Pacote C): evento que o
-- worker nunca processou (fila perdida, payload inválido) não guarda
-- telefone/corpo para sempre. Policy estreita do migrador só enxerga
-- evento com mais de 1 dia; a função controlada apaga só esses, e só o
-- worker executa (tique do varredor). Retry da fila é de minutos —
-- 1 dia é folga ampla sem virar retenção.
-- FOR ALL (não só DELETE): o DELETE com WHERE também passa pela policy
-- de SELECT; sem ela o migrador não enxerga a linha antiga e apaga 0.
CREATE POLICY whatsapp_inbound_events_migrator_purge ON app.whatsapp_inbound_events
  FOR ALL TO retorna_migrator
  USING (created_at < now() - interval '1 day')
  WITH CHECK (created_at < now() - interval '1 day');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.purge_stale_whatsapp_inbound_events()
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_deleted int := 0;
  v_prev text := current_setting('app.organization_id', true);
BEGIN
  PERFORM set_config('app.organization_id', '00000000-0000-0000-0000-000000000000', true);
  DELETE FROM app.whatsapp_inbound_events
   WHERE created_at < now() - interval '1 day';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  PERFORM set_config('app.organization_id', coalesce(v_prev, ''), true);
  RETURN v_deleted;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_stale_whatsapp_inbound_events() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_stale_whatsapp_inbound_events() TO retorna_worker;
