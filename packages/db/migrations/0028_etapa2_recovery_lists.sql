CREATE TABLE "app"."recovery_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"eligibility_result" text NOT NULL,
	"eligibility_reason" text NOT NULL,
	"chosen_channel_id" uuid,
	"chosen_channel" text,
	"eligibility_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"context_snapshot_id" uuid,
	"strategy" text,
	"requires_human_review" boolean DEFAULT false NOT NULL,
	"priority_score" integer,
	"priority_factors" jsonb,
	"priority_version" text,
	"evaluated_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recovery_candidates_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "recovery_candidates_list_contact" UNIQUE("organization_id","list_id","contact_id"),
	CONSTRAINT "recovery_candidates_result" CHECK ("app"."recovery_candidates"."eligibility_result" in ('eligible', 'ineligible', 'blocked', 'unknown')),
	CONSTRAINT "recovery_candidates_reason" CHECK (btrim("app"."recovery_candidates"."eligibility_reason") <> ''),
	CONSTRAINT "recovery_candidates_strategy" CHECK ("app"."recovery_candidates"."strategy" is null or "app"."recovery_candidates"."strategy" in ('contextual', 'partial_contextual', 'neutral')),
	CONSTRAINT "recovery_candidates_chosen_channel" CHECK ("app"."recovery_candidates"."chosen_channel" is null or "app"."recovery_candidates"."chosen_channel" in ('email', 'whatsapp', 'phone')),
	CONSTRAINT "recovery_candidates_priority_coherence" CHECK (("app"."recovery_candidates"."eligibility_result" = 'eligible') = ("app"."recovery_candidates"."priority_score" is not null)
        AND ("app"."recovery_candidates"."eligibility_result" = 'eligible') = ("app"."recovery_candidates"."priority_factors" is not null)
        AND ("app"."recovery_candidates"."eligibility_result" = 'eligible') = ("app"."recovery_candidates"."priority_version" is not null)
        AND ("app"."recovery_candidates"."eligibility_result" = 'eligible') = ("app"."recovery_candidates"."chosen_channel_id" is not null)
        AND ("app"."recovery_candidates"."chosen_channel_id" is null) = ("app"."recovery_candidates"."chosen_channel" is null)),
	CONSTRAINT "recovery_candidates_score_range" CHECK ("app"."recovery_candidates"."priority_score" is null or "app"."recovery_candidates"."priority_score" between 0 and 1000),
	CONSTRAINT "recovery_candidates_factors_array" CHECK ("app"."recovery_candidates"."priority_factors" is null or jsonb_typeof("app"."recovery_candidates"."priority_factors") = 'array'),
	CONSTRAINT "recovery_candidates_refs_array" CHECK (jsonb_typeof("app"."recovery_candidates"."eligibility_refs") = 'array')
);
--> statement-breakpoint
CREATE TABLE "app"."recovery_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"universe" text NOT NULL,
	"purpose" text NOT NULL,
	"channels" text[] NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by" uuid NOT NULL,
	"last_calculated_at" timestamp with time zone,
	"calculation_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recovery_lists_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "recovery_lists_name_len" CHECK (char_length(btrim("app"."recovery_lists"."name")) between 1 and 120),
	CONSTRAINT "recovery_lists_universe" CHECK ("app"."recovery_lists"."universe" in ('customer', 'lead')),
	CONSTRAINT "recovery_lists_purpose" CHECK ("app"."recovery_lists"."purpose" in ('commercial_reactivation', 'service_followup')),
	CONSTRAINT "recovery_lists_channels" CHECK (cardinality("app"."recovery_lists"."channels") between 1 and 3
        AND "app"."recovery_lists"."channels" <@ ARRAY['email', 'whatsapp', 'phone']::text[]),
	CONSTRAINT "recovery_lists_status" CHECK ("app"."recovery_lists"."status" = 'draft'),
	CONSTRAINT "recovery_lists_calculation" CHECK (("app"."recovery_lists"."last_calculated_at" is null) = ("app"."recovery_lists"."calculation_version" is null))
);
--> statement-breakpoint
ALTER TABLE "app"."contact_channels" ADD CONSTRAINT "contact_channels_org_contact_id_channel" UNIQUE("organization_id","contact_id","id","channel");--> statement-breakpoint
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_org_contact_id" UNIQUE("organization_id","contact_id","id");--> statement-breakpoint
ALTER TABLE "app"."recovery_candidates" ADD CONSTRAINT "recovery_candidates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."recovery_candidates" ADD CONSTRAINT "recovery_candidates_list_fk" FOREIGN KEY ("organization_id","list_id") REFERENCES "app"."recovery_lists"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."recovery_candidates" ADD CONSTRAINT "recovery_candidates_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."recovery_candidates" ADD CONSTRAINT "recovery_candidates_chosen_channel_fk" FOREIGN KEY ("organization_id","contact_id","chosen_channel_id","chosen_channel") REFERENCES "app"."contact_channels"("organization_id","contact_id","id","channel") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."recovery_candidates" ADD CONSTRAINT "recovery_candidates_snapshot_fk" FOREIGN KEY ("organization_id","contact_id","context_snapshot_id") REFERENCES "app"."context_snapshots"("organization_id","contact_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."recovery_lists" ADD CONSTRAINT "recovery_lists_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recovery_candidates_order_idx" ON "app"."recovery_candidates" USING btree ("organization_id","list_id","priority_score" DESC NULLS LAST,"contact_id");--> statement-breakpoint
CREATE INDEX "recovery_lists_org_created_idx" ON "app"."recovery_lists" USING btree ("organization_id","created_at" DESC NULLS LAST);--> statement-breakpoint
-- Etapa 2.9 — Lista de reativação (decisões D-1–D-9 aprovadas por Marlon em
-- 2026-12-12). A parte acima foi gerada por `drizzle-kit generate` a partir
-- de packages/db/src/schema.ts; abaixo, a parte manual (RLS, policies,
-- grants), no padrão 0026.
--
-- Lista mínima em rascunho (D-1/D11) e candidato único por (lista, contato)
-- (D-2). Montagem síncrona pela web (D-6): somente retorna_app acessa —
-- SELECT/INSERT/UPDATE nas listas (sem DELETE: excluir lista não existe na
-- v1, D-7) e SELECT/INSERT/UPDATE/DELETE nos candidatos (recalcular
-- atualiza a linha e remove quem saiu do universo). Worker e monitor sem
-- acesso (nenhuma fila, nenhum check novo). As FKs compostas incluem
-- contact_id (destino/snapshot são do próprio contato, por construção) e
-- têm ON DELETE CASCADE: a exclusão assíncrona (2.7c-5) apaga canais em
-- lotes antes do contato, e canal/snapshot apagado remove a foto do
-- candidato (recálculo recria) sem travar a exclusão do titular (D12) e
-- sem tocar nas funções de exclusão; a pré-contagem do teto síncrono não soma candidatos
-- (1 linha por lista — bound pequeno e declarado, especificação §2.9).
-- Nenhum expurgo automático (retenção depende de PD-13).
ALTER TABLE app.recovery_lists ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.recovery_lists FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.recovery_candidates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.recovery_candidates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY recovery_lists_select ON app.recovery_lists FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY recovery_lists_insert ON app.recovery_lists FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY recovery_lists_update ON app.recovery_lists FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY recovery_candidates_select ON app.recovery_candidates FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY recovery_candidates_insert ON app.recovery_candidates FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY recovery_candidates_update ON app.recovery_candidates FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY recovery_candidates_delete ON app.recovery_candidates FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
REVOKE ALL ON app.recovery_lists FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
REVOKE ALL ON app.recovery_candidates FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON app.recovery_lists TO retorna_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON app.recovery_candidates TO retorna_app;
