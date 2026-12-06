CREATE TABLE "app"."companies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_normalized" text NOT NULL,
	"document" text,
	"segment" text,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "companies_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "companies_document" CHECK ("app"."companies"."document" is null or "app"."companies"."document" ~ '^[0-9]{14}$')
);
--> statement-breakpoint
CREATE TABLE "app"."contact_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"value_normalized" text NOT NULL,
	"is_valid" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_channels_org_value" UNIQUE("organization_id","channel","value_normalized"),
	CONSTRAINT "contact_channels_channel" CHECK ("app"."contact_channels"."channel" in ('email', 'whatsapp', 'phone')),
	CONSTRAINT "contact_channels_format" CHECK (("app"."contact_channels"."channel" = 'email' and "app"."contact_channels"."value_normalized" = lower("app"."contact_channels"."value_normalized") and "app"."contact_channels"."value_normalized" ~ '^[^@[:space:]]+@[^@[:space:]]+$')
          or ("app"."contact_channels"."channel" in ('whatsapp', 'phone') and "app"."contact_channels"."value_normalized" ~ '^\+[1-9][0-9]{7,14}$'))
);
--> statement-breakpoint
CREATE TABLE "app"."contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"full_name" text,
	"first_name" text,
	"company_id" uuid,
	"universe" text NOT NULL,
	"lifecycle_stage" text,
	"owner_name" text,
	"last_interaction_at" timestamp with time zone,
	"has_sensitive_data" boolean DEFAULT false NOT NULL,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "contacts_universe" CHECK ("app"."contacts"."universe" in ('customer', 'lead'))
);
--> statement-breakpoint
CREATE TABLE "app"."data_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_sources_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "data_sources_org_name" UNIQUE("organization_id","name"),
	CONSTRAINT "data_sources_type" CHECK ("app"."data_sources"."type" in ('csv')),
	CONSTRAINT "data_sources_name_len" CHECK (char_length("app"."data_sources"."name") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "app"."deals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"contact_id" uuid,
	"company_id" uuid,
	"title" text,
	"stage" text,
	"status" text,
	"amount" numeric(14, 2),
	"currency" char(3),
	"product_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"loss_reason_raw" text,
	"loss_reason_code" text,
	"opened_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deals_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "deals_status" CHECK ("app"."deals"."status" is null or "app"."deals"."status" in ('open', 'won', 'lost')),
	CONSTRAINT "deals_owner" CHECK ("app"."deals"."contact_id" is not null or "app"."deals"."company_id" is not null),
	CONSTRAINT "deals_currency_required" CHECK ("app"."deals"."amount" is null or "app"."deals"."currency" is not null),
	CONSTRAINT "deals_currency_format" CHECK ("app"."deals"."currency" is null or "app"."deals"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE TABLE "app"."external_refs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"data_source_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"external_id" text NOT NULL,
	"contact_id" uuid,
	"company_id" uuid,
	"deal_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_refs_source_key" UNIQUE("organization_id","data_source_id","entity_type","external_id"),
	CONSTRAINT "external_refs_entity" CHECK (("app"."external_refs"."entity_type" = 'contact' and "app"."external_refs"."contact_id" is not null and "app"."external_refs"."company_id" is null and "app"."external_refs"."deal_id" is null)
          or ("app"."external_refs"."entity_type" = 'company' and "app"."external_refs"."company_id" is not null and "app"."external_refs"."contact_id" is null and "app"."external_refs"."deal_id" is null)
          or ("app"."external_refs"."entity_type" = 'deal' and "app"."external_refs"."deal_id" is not null and "app"."external_refs"."contact_id" is null and "app"."external_refs"."company_id" is null)),
	CONSTRAINT "external_refs_external_id_len" CHECK (char_length("app"."external_refs"."external_id") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "app"."field_observations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"contact_id" uuid,
	"company_id" uuid,
	"deal_id" uuid,
	"field" text NOT NULL,
	"value" jsonb,
	"source" text NOT NULL,
	"import_job_id" uuid,
	"source_row_number" integer,
	"import_row_id" uuid,
	"observed_at" timestamp with time zone,
	"assumptions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"applied" boolean DEFAULT false NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "field_observations_one_entity" CHECK (num_nonnulls("app"."field_observations"."contact_id", "app"."field_observations"."company_id", "app"."field_observations"."deal_id") = 1),
	CONSTRAINT "field_observations_row_origin" CHECK ("app"."field_observations"."source_row_number" is null or ("app"."field_observations"."source_row_number" >= 1 and "app"."field_observations"."import_job_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."import_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"import_job_id" uuid NOT NULL,
	"part_number" integer NOT NULL,
	"content" "bytea" NOT NULL,
	"byte_size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_files_job_part" UNIQUE("organization_id","import_job_id","part_number"),
	CONSTRAINT "import_files_part_number" CHECK ("app"."import_files"."part_number" >= 1),
	CONSTRAINT "import_files_part_size" CHECK ("app"."import_files"."byte_size" between 1 and 4194304),
	CONSTRAINT "import_files_size_matches" CHECK (octet_length("app"."import_files"."content") = "app"."import_files"."byte_size")
);
--> statement-breakpoint
CREATE TABLE "app"."import_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"data_source_id" uuid NOT NULL,
	"mapping_profile_id" uuid,
	"kind" text NOT NULL,
	"file_sha256" text,
	"byte_size" bigint,
	"row_count" integer,
	"reference_date" date,
	"status" text DEFAULT 'uploading' NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_jobs_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "import_jobs_kind" CHECK ("app"."import_jobs"."kind" in ('contacts', 'activities')),
	CONSTRAINT "import_jobs_status" CHECK ("app"."import_jobs"."status" in ('uploading', 'queued', 'processing', 'completed', 'failed', 'canceled')),
	CONSTRAINT "import_jobs_sha256" CHECK ("app"."import_jobs"."file_sha256" is null or "app"."import_jobs"."file_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "import_jobs_sha_after_upload" CHECK ("app"."import_jobs"."status" in ('uploading', 'canceled', 'failed') or "app"."import_jobs"."file_sha256" is not null),
	CONSTRAINT "import_jobs_byte_size" CHECK ("app"."import_jobs"."byte_size" is null or "app"."import_jobs"."byte_size" > 0),
	CONSTRAINT "import_jobs_row_count" CHECK ("app"."import_jobs"."row_count" is null or "app"."import_jobs"."row_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."import_rows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"import_job_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"raw" jsonb NOT NULL,
	"normalized" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"contact_id" uuid,
	"company_id" uuid,
	"deal_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_rows_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "import_rows_job_row" UNIQUE("organization_id","import_job_id","row_number"),
	CONSTRAINT "import_rows_row_number" CHECK ("app"."import_rows"."row_number" >= 1),
	CONSTRAINT "import_rows_status" CHECK ("app"."import_rows"."status" in ('pending', 'committed', 'skipped', 'invalid', 'conflict', 'duplicate_in_file'))
);
--> statement-breakpoint
CREATE TABLE "app"."mapping_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"data_source_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"column_map" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mapping_profiles_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "mapping_profiles_kind" CHECK ("app"."mapping_profiles"."kind" in ('contacts', 'activities')),
	CONSTRAINT "mapping_profiles_name_len" CHECK (char_length("app"."mapping_profiles"."name") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "app"."timeline_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"deal_id" uuid,
	"type" text NOT NULL,
	"direction" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"occurred_at_assumed_tz" boolean DEFAULT false NOT NULL,
	"author" text,
	"summary" text,
	"body" text,
	"sensitivity" text DEFAULT 'normal' NOT NULL,
	"source" text NOT NULL,
	"source_ref" text,
	"import_job_id" uuid,
	"source_row_number" integer,
	"import_row_id" uuid,
	"dedup_key" text NOT NULL,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "timeline_events_dedup" UNIQUE("organization_id","dedup_key"),
	CONSTRAINT "timeline_events_type" CHECK ("app"."timeline_events"."type" in ('call', 'email', 'message', 'meeting', 'proposal', 'note', 'stage_change', 'purchase', 'other')),
	CONSTRAINT "timeline_events_direction" CHECK ("app"."timeline_events"."direction" is null or "app"."timeline_events"."direction" in ('inbound', 'outbound')),
	CONSTRAINT "timeline_events_sensitivity" CHECK ("app"."timeline_events"."sensitivity" in ('normal', 'sensitive')),
	CONSTRAINT "timeline_events_row_origin" CHECK ("app"."timeline_events"."source_row_number" is null or ("app"."timeline_events"."source_row_number" >= 1 and "app"."timeline_events"."import_job_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."companies" ADD CONSTRAINT "companies_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."contact_channels" ADD CONSTRAINT "contact_channels_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."contact_channels" ADD CONSTRAINT "contact_channels_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."contacts" ADD CONSTRAINT "contacts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."contacts" ADD CONSTRAINT "contacts_company_fk" FOREIGN KEY ("organization_id","company_id") REFERENCES "app"."companies"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."data_sources" ADD CONSTRAINT "data_sources_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."deals" ADD CONSTRAINT "deals_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."deals" ADD CONSTRAINT "deals_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."deals" ADD CONSTRAINT "deals_company_fk" FOREIGN KEY ("organization_id","company_id") REFERENCES "app"."companies"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_refs" ADD CONSTRAINT "external_refs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_refs" ADD CONSTRAINT "external_refs_source_fk" FOREIGN KEY ("organization_id","data_source_id") REFERENCES "app"."data_sources"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_refs" ADD CONSTRAINT "external_refs_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_refs" ADD CONSTRAINT "external_refs_company_fk" FOREIGN KEY ("organization_id","company_id") REFERENCES "app"."companies"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."external_refs" ADD CONSTRAINT "external_refs_deal_fk" FOREIGN KEY ("organization_id","deal_id") REFERENCES "app"."deals"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."field_observations" ADD CONSTRAINT "field_observations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."field_observations" ADD CONSTRAINT "field_observations_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."field_observations" ADD CONSTRAINT "field_observations_company_fk" FOREIGN KEY ("organization_id","company_id") REFERENCES "app"."companies"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."field_observations" ADD CONSTRAINT "field_observations_deal_fk" FOREIGN KEY ("organization_id","deal_id") REFERENCES "app"."deals"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."field_observations" ADD CONSTRAINT "field_observations_job_fk" FOREIGN KEY ("organization_id","import_job_id") REFERENCES "app"."import_jobs"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_files" ADD CONSTRAINT "import_files_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_files" ADD CONSTRAINT "import_files_job_fk" FOREIGN KEY ("organization_id","import_job_id") REFERENCES "app"."import_jobs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_jobs" ADD CONSTRAINT "import_jobs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_jobs" ADD CONSTRAINT "import_jobs_source_fk" FOREIGN KEY ("organization_id","data_source_id") REFERENCES "app"."data_sources"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_jobs" ADD CONSTRAINT "import_jobs_profile_fk" FOREIGN KEY ("organization_id","mapping_profile_id") REFERENCES "app"."mapping_profiles"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_rows" ADD CONSTRAINT "import_rows_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."import_rows" ADD CONSTRAINT "import_rows_job_fk" FOREIGN KEY ("organization_id","import_job_id") REFERENCES "app"."import_jobs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."mapping_profiles" ADD CONSTRAINT "mapping_profiles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."mapping_profiles" ADD CONSTRAINT "mapping_profiles_source_fk" FOREIGN KEY ("organization_id","data_source_id") REFERENCES "app"."data_sources"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."timeline_events" ADD CONSTRAINT "timeline_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."timeline_events" ADD CONSTRAINT "timeline_events_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "app"."contacts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."timeline_events" ADD CONSTRAINT "timeline_events_deal_fk" FOREIGN KEY ("organization_id","deal_id") REFERENCES "app"."deals"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."timeline_events" ADD CONSTRAINT "timeline_events_job_fk" FOREIGN KEY ("organization_id","import_job_id") REFERENCES "app"."import_jobs"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "companies_org_document" ON "app"."companies" USING btree ("organization_id","document") WHERE "app"."companies"."document" is not null;--> statement-breakpoint
CREATE INDEX "companies_org_name_idx" ON "app"."companies" USING btree ("organization_id","name_normalized");--> statement-breakpoint
CREATE INDEX "contact_channels_contact_idx" ON "app"."contact_channels" USING btree ("organization_id","contact_id");--> statement-breakpoint
CREATE INDEX "deals_contact_idx" ON "app"."deals" USING btree ("organization_id","contact_id");--> statement-breakpoint
CREATE INDEX "field_observations_contact_idx" ON "app"."field_observations" USING btree ("organization_id","contact_id","field","observed_at");--> statement-breakpoint
CREATE INDEX "field_observations_company_idx" ON "app"."field_observations" USING btree ("organization_id","company_id","field","observed_at");--> statement-breakpoint
CREATE INDEX "field_observations_deal_idx" ON "app"."field_observations" USING btree ("organization_id","deal_id","field","observed_at");--> statement-breakpoint
CREATE INDEX "import_jobs_org_sha_idx" ON "app"."import_jobs" USING btree ("organization_id","file_sha256");--> statement-breakpoint
CREATE INDEX "import_rows_job_status_idx" ON "app"."import_rows" USING btree ("organization_id","import_job_id","status");--> statement-breakpoint
CREATE INDEX "timeline_events_contact_idx" ON "app"."timeline_events" USING btree ("organization_id","contact_id","occurred_at");