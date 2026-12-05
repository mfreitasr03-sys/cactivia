-- Idempotência única por (scope, key): a mesma chave de negócio em operações
-- diferentes não deve colidir. A tabela só existe desde a Etapa 0 (sem dados de produção).
ALTER TABLE "ops"."idempotency_keys" DROP CONSTRAINT "idempotency_keys_pkey";--> statement-breakpoint
ALTER TABLE "ops"."idempotency_keys" ADD CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY("scope","key");
