-- Validação de FKs novas que referenciam tabelas com RLS forçada: o Postgres avalia as
-- políticas, que exigem contexto de organização. Contexto neutro só nesta transação (o
-- papel de migração não tem BYPASSRLS); a tabela referenciadora é nova e vazia.
SELECT set_config('app.organization_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
CREATE TABLE "app"."import_declarations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"import_job_id" uuid NOT NULL,
	"file_sha256" text NOT NULL,
	"mapping_profile_id" uuid,
	"column_map" jsonb NOT NULL,
	"declared_by" uuid NOT NULL,
	"declarant_role" text NOT NULL,
	"declaration_text_version" text NOT NULL,
	"declaration_text_sha256" text NOT NULL,
	"declared_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_declarations_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "import_declarations_sha256" CHECK ("app"."import_declarations"."file_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "import_declarations_column_map" CHECK (jsonb_typeof("app"."import_declarations"."column_map") = 'object'),
	CONSTRAINT "import_declarations_role" CHECK ("app"."import_declarations"."declarant_role" in ('owner', 'admin', 'operator')),
	CONSTRAINT "import_declarations_text_version" CHECK (coalesce(btrim("app"."import_declarations"."declaration_text_version"), '') <> ''),
	CONSTRAINT "import_declarations_text_sha256" CHECK ("app"."import_declarations"."declaration_text_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "app"."import_declarations" ADD CONSTRAINT "import_declarations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_declarations" ADD CONSTRAINT "import_declarations_job_sha_fk" FOREIGN KEY ("organization_id","import_job_id","file_sha256") REFERENCES "app"."import_jobs"("organization_id","id","file_sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_declarations" ADD CONSTRAINT "import_declarations_profile_fk" FOREIGN KEY ("organization_id","mapping_profile_id") REFERENCES "app"."mapping_profiles"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "import_declarations_org_job_idx" ON "app"."import_declarations" USING btree ("organization_id","import_job_id");