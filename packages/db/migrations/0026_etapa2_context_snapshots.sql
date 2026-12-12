CREATE TABLE "app"."context_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"engine_version" text NOT NULL,
	"as_of" timestamp with time zone NOT NULL,
	"input_fingerprint" text NOT NULL,
	"universe" text NOT NULL,
	"stage" text NOT NULL,
	"interruption" text NOT NULL,
	"sufficiency_level" text NOT NULL,
	"sufficiency_score" integer NOT NULL,
	"strategy" text NOT NULL,
	"requires_human_review" boolean NOT NULL,
	"package" jsonb NOT NULL,
	"supersedes_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "context_snapshots_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "context_snapshots_dedupe" UNIQUE("organization_id","contact_id","engine_version","input_fingerprint"),
	CONSTRAINT "context_snapshots_universe" CHECK ("app"."context_snapshots"."universe" in ('customer', 'lead')),
	CONSTRAINT "context_snapshots_sufficiency_level" CHECK ("app"."context_snapshots"."sufficiency_level" in ('sufficient', 'partial', 'insufficient')),
	CONSTRAINT "context_snapshots_sufficiency_score" CHECK ("app"."context_snapshots"."sufficiency_score" between 0 and 100),
	CONSTRAINT "context_snapshots_strategy" CHECK ("app"."context_snapshots"."strategy" in ('contextual', 'partial_contextual', 'neutral')),
	CONSTRAINT "context_snapshots_fingerprint" CHECK ("app"."context_snapshots"."input_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "context_snapshots_no_self_supersedes" CHECK ("app"."context_snapshots"."supersedes_id" <> "app"."context_snapshots"."id")
);
--> statement-breakpoint
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_supersedes_fk" FOREIGN KEY ("organization_id","supersedes_id") REFERENCES "app"."context_snapshots"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "context_snapshots_contact_latest_idx" ON "app"."context_snapshots" USING btree ("organization_id","contact_id","created_at" DESC NULLS LAST);--> statement-breakpoint
-- Etapa 2.8 — Context Engine v1 (decisões D-1–D-9 aprovadas por Marlon em
-- 2026-12-12). A parte acima foi gerada por `drizzle-kit generate` a partir
-- de packages/db/src/schema.ts; abaixo, a parte manual (RLS, policies,
-- grants), no padrão 0009/0025.
--
-- Snapshot imutável ancorado em (organização, contato) — D-1. Somente
-- SELECT/INSERT para retorna_app e retorna_worker; nenhum UPDATE/DELETE de
-- papel de execução (imutabilidade por grant, não por convenção). Monitor
-- sem acesso (D-9: nenhum check novo). A FK composta com ON DELETE CASCADE
-- remove os snapshots na exclusão do contato (D12) sem tocar nas funções
-- de exclusão; a pré-contagem do teto síncrono não soma snapshots — D-8,
-- follow-up registrado (dedupe por fingerprint limita a cadeia). Nenhum
-- expurgo automático de substituídos (retenção depende de PD-13).
ALTER TABLE app.context_snapshots ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.context_snapshots FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY context_snapshots_select ON app.context_snapshots FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
CREATE POLICY context_snapshots_insert ON app.context_snapshots FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id() AND created_at = now());
--> statement-breakpoint
REVOKE ALL ON app.context_snapshots FROM retorna_app, retorna_worker, retorna_monitor;
--> statement-breakpoint
GRANT SELECT, INSERT ON app.context_snapshots TO retorna_app, retorna_worker;
