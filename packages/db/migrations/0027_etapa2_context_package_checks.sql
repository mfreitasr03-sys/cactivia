-- Endurecimento pós-2.8 (auditorias da PR #35, ordem de Marlon em
-- 2026-12-12): o `package` jsonb do snapshot ganha forma mínima e coerência
-- com as colunas no próprio banco — INSERT direto de papel de execução não
-- grava mais '{}' nem fato sem evidência. Checks de forma, não de rubrica:
-- chaves extras de versões futuras passam; a validação completa continua
-- sendo o schema do serviço. Constraints geradas por drizzle-kit a partir
-- de schema.ts (snapshot 0027).
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_package_object" CHECK (jsonb_typeof("app"."context_snapshots"."package") = 'object');--> statement-breakpoint
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_package_shape" CHECK ("app"."context_snapshots"."package" ?& ARRAY['engineVersion','contactId','universe','asOf','inputFingerprint','timeline','timelineTotal','facts','inferences','unknowns','conflicts','stage','interruption','sufficiency','strategy','strategyReason','requiresHumanReview','usableForMessage']
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'timeline') = 'array'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'timelineTotal') = 'number'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'facts') = 'array'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'inferences') = 'array'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'unknowns') = 'array'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'conflicts') = 'array'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'sufficiency') = 'object'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'requiresHumanReview') = 'boolean'
        AND jsonb_typeof("app"."context_snapshots"."package" -> 'usableForMessage') = 'object');--> statement-breakpoint
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_package_coherence" CHECK ("app"."context_snapshots"."package" ->> 'engineVersion' = "app"."context_snapshots"."engine_version"
        AND "app"."context_snapshots"."package" ->> 'contactId' = "app"."context_snapshots"."contact_id"::text
        AND "app"."context_snapshots"."package" ->> 'universe' = "app"."context_snapshots"."universe"
        AND "app"."context_snapshots"."package" ->> 'inputFingerprint' = "app"."context_snapshots"."input_fingerprint"
        AND "app"."context_snapshots"."package" ->> 'stage' = "app"."context_snapshots"."stage"
        AND "app"."context_snapshots"."package" ->> 'interruption' = "app"."context_snapshots"."interruption"
        AND "app"."context_snapshots"."package" ->> 'strategy' = "app"."context_snapshots"."strategy"
        AND "app"."context_snapshots"."package" -> 'sufficiency' ->> 'level' = "app"."context_snapshots"."sufficiency_level"
        AND CASE WHEN "app"."context_snapshots"."package" -> 'sufficiency' ->> 'score' ~ '^[0-9]+$'
                 THEN ("app"."context_snapshots"."package" -> 'sufficiency' ->> 'score')::int = "app"."context_snapshots"."sufficiency_score"
                 ELSE false END
        AND "app"."context_snapshots"."package" -> 'requiresHumanReview' = to_jsonb("app"."context_snapshots"."requires_human_review")
        AND CASE WHEN "app"."context_snapshots"."package" ->> 'asOf' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
                 THEN ("app"."context_snapshots"."package" ->> 'asOf')::timestamptz = "app"."context_snapshots"."as_of"
                 ELSE false END);--> statement-breakpoint
ALTER TABLE "app"."context_snapshots" ADD CONSTRAINT "context_snapshots_package_evidence" CHECK (NOT jsonb_path_exists("app"."context_snapshots"."package", '$.facts[*] ? (!exists(@.evidence) || @.evidence.type() != "array" || @.evidence.size() == 0)')
        AND NOT jsonb_path_exists("app"."context_snapshots"."package", '$.inferences[*] ? (!exists(@.evidence) || @.evidence.type() != "array" || @.evidence.size() == 0)')
        AND NOT jsonb_path_exists("app"."context_snapshots"."package", '$.facts[*].evidence[*] ? (!exists(@.type) || (@.type != "timeline_event" && @.type != "deal" && @.type != "field_observation" && @.type != "contact" && @.type != "company"))')
        AND NOT jsonb_path_exists("app"."context_snapshots"."package", '$.inferences[*].evidence[*] ? (!exists(@.type) || (@.type != "timeline_event" && @.type != "deal" && @.type != "field_observation" && @.type != "contact" && @.type != "company"))')
        AND NOT jsonb_path_exists("app"."context_snapshots"."package", '$.facts[*].evidence[*] ? (!exists(@.id) || !(@.id like_regex "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"))')
        AND NOT jsonb_path_exists("app"."context_snapshots"."package", '$.inferences[*].evidence[*] ? (!exists(@.id) || !(@.id like_regex "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"))'));
