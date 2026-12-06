-- Validação de FKs novas que referenciam tabelas com RLS forçada: o Postgres avalia as
-- políticas, que exigem contexto de organização. Contexto neutro só nesta transação (o
-- papel de migração não tem BYPASSRLS); as tabelas referenciadoras são novas e vazias.
SELECT set_config('app.organization_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
CREATE TABLE "app"."communication_permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "app"."communication_permissions_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"contact_channel_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"purpose" text NOT NULL,
	"legal_basis" text,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attestation_id" uuid,
	"import_job_id" uuid,
	"source_row_number" integer,
	"import_row_id" uuid,
	"captured_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revocation_source" text,
	"recorded_by" uuid,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"supersedes_id" uuid,
	CONSTRAINT "communication_permissions_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "communication_permissions_chain_key" UNIQUE("organization_id","contact_channel_id","purpose","id"),
	CONSTRAINT "communication_permissions_no_self" CHECK ("app"."communication_permissions"."supersedes_id" <> "app"."communication_permissions"."id"),
	CONSTRAINT "communication_permissions_channel" CHECK ("app"."communication_permissions"."channel" in ('email', 'whatsapp', 'phone')),
	CONSTRAINT "communication_permissions_purpose" CHECK ("app"."communication_permissions"."purpose" in ('commercial_reactivation', 'service_followup')),
	CONSTRAINT "communication_permissions_legal_basis" CHECK ("app"."communication_permissions"."legal_basis" is null or "app"."communication_permissions"."legal_basis" in ('consent', 'legitimate_interest', 'contract')),
	CONSTRAINT "communication_permissions_status" CHECK ("app"."communication_permissions"."status" in ('granted', 'revoked')),
	CONSTRAINT "communication_permissions_source" CHECK ("app"."communication_permissions"."source" in ('csv_import', 'crm_sync', 'whatsapp_inbound', 'web_form', 'manual')),
	CONSTRAINT "communication_permissions_granted" CHECK ("app"."communication_permissions"."status" <> 'granted' or (
            "app"."communication_permissions"."legal_basis" is not null
            and "app"."communication_permissions"."evidence" not in ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb)
            and "app"."communication_permissions"."captured_at" is not null
            and "app"."communication_permissions"."captured_at" <= "app"."communication_permissions"."recorded_at"
            and "app"."communication_permissions"."revocation_source" is null)),
	CONSTRAINT "communication_permissions_revoked" CHECK ("app"."communication_permissions"."status" <> 'revoked' or coalesce(btrim("app"."communication_permissions"."revocation_source"), '') <> ''),
	CONSTRAINT "communication_permissions_whatsapp_inbound" CHECK ("app"."communication_permissions"."source" <> 'whatsapp_inbound' or "app"."communication_permissions"."status" = 'revoked' or (
            coalesce("app"."communication_permissions"."evidence" ->> 'kind', '') = 'explicit_opt_in'
            and coalesce("app"."communication_permissions"."evidence" ->> 'provider_message_id', '') <> ''
            and coalesce("app"."communication_permissions"."evidence" ->> 'purpose', '') = "app"."communication_permissions"."purpose")),
	CONSTRAINT "communication_permissions_expires" CHECK ("app"."communication_permissions"."expires_at" is null or "app"."communication_permissions"."captured_at" is null or "app"."communication_permissions"."expires_at" > "app"."communication_permissions"."captured_at"),
	CONSTRAINT "communication_permissions_row_origin" CHECK ("app"."communication_permissions"."source_row_number" is null or ("app"."communication_permissions"."source_row_number" >= 1 and "app"."communication_permissions"."import_job_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."permission_attestations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"import_job_id" uuid NOT NULL,
	"file_sha256" text NOT NULL,
	"row_scope" jsonb NOT NULL,
	"channels" text[] NOT NULL,
	"purpose" text NOT NULL,
	"legal_basis" text NOT NULL,
	"source_description" text NOT NULL,
	"evidence_refs" jsonb NOT NULL,
	"declaration_text_version" text NOT NULL,
	"declaration_text_sha256" text NOT NULL,
	"attested_by" uuid NOT NULL,
	"attester_role" text NOT NULL,
	"reauthenticated_at" timestamp with time zone NOT NULL,
	"attested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "permission_attestations_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "permission_attestations_sha256" CHECK ("app"."permission_attestations"."file_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "permission_attestations_row_scope" CHECK (("app"."permission_attestations"."row_scope" = '{"type":"all"}'::jsonb)
          or coalesce(
               "app"."permission_attestations"."row_scope" ->> 'type' = 'rows'
               and jsonb_typeof("app"."permission_attestations"."row_scope" -> 'from') = 'number'
               and jsonb_typeof("app"."permission_attestations"."row_scope" -> 'to') = 'number'
               and ("app"."permission_attestations"."row_scope" ->> 'from')::numeric >= 1
               and ("app"."permission_attestations"."row_scope" ->> 'to')::numeric >= ("app"."permission_attestations"."row_scope" ->> 'from')::numeric
               and ("app"."permission_attestations"."row_scope" - 'type' - 'from' - 'to') = '{}'::jsonb,
             false)),
	CONSTRAINT "permission_attestations_channels" CHECK (cardinality("app"."permission_attestations"."channels") >= 1 and "app"."permission_attestations"."channels" <@ array['email', 'whatsapp', 'phone']::text[]),
	CONSTRAINT "permission_attestations_purpose" CHECK ("app"."permission_attestations"."purpose" in ('commercial_reactivation', 'service_followup')),
	CONSTRAINT "permission_attestations_legal_basis" CHECK ("app"."permission_attestations"."legal_basis" in ('consent', 'legitimate_interest', 'contract')),
	CONSTRAINT "permission_attestations_source_description" CHECK (coalesce(btrim("app"."permission_attestations"."source_description"), '') <> ''),
	CONSTRAINT "permission_attestations_evidence" CHECK (jsonb_typeof("app"."permission_attestations"."evidence_refs") = 'array' and jsonb_array_length("app"."permission_attestations"."evidence_refs") >= 1),
	CONSTRAINT "permission_attestations_declaration_version" CHECK (coalesce(btrim("app"."permission_attestations"."declaration_text_version"), '') <> ''),
	CONSTRAINT "permission_attestations_declaration_sha256" CHECK ("app"."permission_attestations"."declaration_text_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "permission_attestations_role" CHECK ("app"."permission_attestations"."attester_role" in ('owner', 'admin')),
	CONSTRAINT "permission_attestations_reauth_window" CHECK ("app"."permission_attestations"."reauthenticated_at" <= "app"."permission_attestations"."attested_at"
          and "app"."permission_attestations"."reauthenticated_at" >= "app"."permission_attestations"."attested_at" - interval '10 minutes')
);
--> statement-breakpoint
CREATE TABLE "app"."suppression_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"purpose" text NOT NULL,
	"value_kind" text NOT NULL,
	"value_hmac" "bytea" NOT NULL,
	"key_version" text NOT NULL,
	"effect" text DEFAULT 'block' NOT NULL,
	"reason" text NOT NULL,
	"scope_justification" text,
	"pending_review" boolean DEFAULT false NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_justification" text,
	"supersedes_id" uuid,
	"supersedes_pending_review" boolean,
	"release_target_id" uuid GENERATED ALWAYS AS (case when effect = 'release' then supersedes_id end) STORED,
	"release_target_effect" text GENERATED ALWAYS AS (case when effect = 'release' then 'block' end) STORED,
	"source" text NOT NULL,
	"created_by" uuid,
	"retain_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suppression_entries_org_id" UNIQUE("organization_id","id"),
	CONSTRAINT "suppression_entries_identity_key" UNIQUE("organization_id","id","value_kind","value_hmac","key_version","pending_review"),
	CONSTRAINT "suppression_entries_scope_key" UNIQUE("organization_id","id","channel","purpose","effect"),
	CONSTRAINT "suppression_entries_no_self" CHECK ("app"."suppression_entries"."supersedes_id" <> "app"."suppression_entries"."id"),
	CONSTRAINT "suppression_entries_channel" CHECK ("app"."suppression_entries"."channel" in ('email', 'whatsapp', 'phone', 'all')),
	CONSTRAINT "suppression_entries_purpose" CHECK ("app"."suppression_entries"."purpose" in ('commercial_reactivation', 'service_followup', 'all')),
	CONSTRAINT "suppression_entries_value_kind" CHECK ("app"."suppression_entries"."value_kind" in ('email', 'phone')),
	CONSTRAINT "suppression_entries_kind_channel" CHECK ("app"."suppression_entries"."channel" = 'all' or ("app"."suppression_entries"."channel" = 'email') = ("app"."suppression_entries"."value_kind" = 'email')),
	CONSTRAINT "suppression_entries_hmac_len" CHECK (octet_length("app"."suppression_entries"."value_hmac") = 32),
	CONSTRAINT "suppression_entries_key_version" CHECK ("app"."suppression_entries"."key_version" ~ '^v[0-9]+$'),
	CONSTRAINT "suppression_entries_effect" CHECK ("app"."suppression_entries"."effect" in ('block', 'release')),
	CONSTRAINT "suppression_entries_reason" CHECK ("app"."suppression_entries"."reason" in ('opt_out', 'bounce', 'complaint', 'manual', 'legal', 'erasure')),
	CONSTRAINT "suppression_entries_source" CHECK (coalesce(btrim("app"."suppression_entries"."source"), '') <> ''),
	CONSTRAINT "suppression_entries_scope_justification" CHECK (("app"."suppression_entries"."channel" <> 'all' and "app"."suppression_entries"."purpose" <> 'all') or coalesce(btrim("app"."suppression_entries"."scope_justification"), '') <> ''),
	CONSTRAINT "suppression_entries_supersedes_review_flag" CHECK (("app"."suppression_entries"."supersedes_id" is null) = ("app"."suppression_entries"."supersedes_pending_review" is null)),
	CONSTRAINT "suppression_entries_review_required" CHECK ("app"."suppression_entries"."supersedes_id" is null or (
            "app"."suppression_entries"."reviewed_by" is not null
            and "app"."suppression_entries"."reviewed_at" is not null
            and "app"."suppression_entries"."reviewed_at" <= "app"."suppression_entries"."created_at"
            and coalesce(btrim("app"."suppression_entries"."review_justification"), '') <> '')),
	CONSTRAINT "suppression_entries_release_requires_target" CHECK ("app"."suppression_entries"."effect" <> 'release' or "app"."suppression_entries"."supersedes_id" is not null)
);
--> statement-breakpoint
-- UNIQUE aditivos (I7) antes das FKs compostas que os referenciam.
ALTER TABLE "app"."contact_channels" ADD CONSTRAINT "contact_channels_org_id_channel" UNIQUE("organization_id","id","channel");--> statement-breakpoint
ALTER TABLE "app"."import_jobs" ADD CONSTRAINT "import_jobs_org_id_sha" UNIQUE("organization_id","id","file_sha256");--> statement-breakpoint
ALTER TABLE "app"."communication_permissions" ADD CONSTRAINT "communication_permissions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."communication_permissions" ADD CONSTRAINT "communication_permissions_channel_fk" FOREIGN KEY ("organization_id","contact_channel_id","channel") REFERENCES "app"."contact_channels"("organization_id","id","channel") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."communication_permissions" ADD CONSTRAINT "communication_permissions_supersedes_fk" FOREIGN KEY ("organization_id","contact_channel_id","purpose","supersedes_id") REFERENCES "app"."communication_permissions"("organization_id","contact_channel_id","purpose","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."communication_permissions" ADD CONSTRAINT "communication_permissions_attestation_fk" FOREIGN KEY ("organization_id","attestation_id") REFERENCES "app"."permission_attestations"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."communication_permissions" ADD CONSTRAINT "communication_permissions_job_fk" FOREIGN KEY ("organization_id","import_job_id") REFERENCES "app"."import_jobs"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."permission_attestations" ADD CONSTRAINT "permission_attestations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."permission_attestations" ADD CONSTRAINT "permission_attestations_job_sha_fk" FOREIGN KEY ("organization_id","import_job_id","file_sha256") REFERENCES "app"."import_jobs"("organization_id","id","file_sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."suppression_entries" ADD CONSTRAINT "suppression_entries_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."suppression_entries" ADD CONSTRAINT "suppression_entries_supersedes_fk" FOREIGN KEY ("organization_id","supersedes_id","value_kind","value_hmac","key_version","supersedes_pending_review") REFERENCES "app"."suppression_entries"("organization_id","id","value_kind","value_hmac","key_version","pending_review") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."suppression_entries" ADD CONSTRAINT "suppression_entries_release_scope_fk" FOREIGN KEY ("organization_id","release_target_id","channel","purpose","release_target_effect") REFERENCES "app"."suppression_entries"("organization_id","id","channel","purpose","effect") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "communication_permissions_one_root" ON "app"."communication_permissions" USING btree ("organization_id","contact_channel_id","purpose") WHERE "app"."communication_permissions"."supersedes_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "communication_permissions_one_successor" ON "app"."communication_permissions" USING btree ("organization_id","supersedes_id") WHERE "app"."communication_permissions"."supersedes_id" is not null;--> statement-breakpoint
CREATE INDEX "communication_permissions_chain_idx" ON "app"."communication_permissions" USING btree ("organization_id","contact_channel_id","purpose","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "suppression_entries_one_successor" ON "app"."suppression_entries" USING btree ("organization_id","supersedes_id") WHERE "app"."suppression_entries"."supersedes_id" is not null;--> statement-breakpoint
CREATE INDEX "suppression_entries_lookup_idx" ON "app"."suppression_entries" USING btree ("organization_id","value_hmac","key_version");