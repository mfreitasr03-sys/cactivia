ALTER TABLE "app"."deals" DROP CONSTRAINT "deals_owner";--> statement-breakpoint
ALTER TABLE "app"."deals" ADD COLUMN "anonymized_by_erasure" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."deals" ADD CONSTRAINT "deals_owner" CHECK (("app"."deals"."contact_id" is not null or "app"."deals"."company_id" is not null or "app"."deals"."anonymized_by_erasure") and (not "app"."deals"."anonymized_by_erasure" or "app"."deals"."contact_id" is null));--> statement-breakpoint
-- PR 2.7c-1 (D-2): a marca só é gravável pela web através da política
-- owner/admin de deals_update_web (0015) — concede-se apenas esta coluna.
GRANT UPDATE (anonymized_by_erasure) ON app.deals TO retorna_app;
