-- Etapa 2.7c-3, G-21/G-22 (implementação autorizada pelo CTO conforme o
-- fechamento consolidado de precisão e a deliberação D-1–D-5, 2026-12-08).
--
-- Papel novo `retorna_monitor` (criado pelo bootstrap) + tabela de estado
-- `ops.monitor_check_runs` + grants mínimos por coluna (Adendo de Precisão,
-- ponto 1) + policy D-4 (opção A APROVADA) em `app.organizations`.
--
-- A tabela registra uma linha por execução do executor de monitoramento:
-- veredito global + vereditos por check (jsonb) + decisão de alerta
-- (`alert_due`) + resultado do ping de heartbeat (`heartbeat_pinged`).
-- `alert_due = true` significa "o executor decidiu que um sinal de breach
-- é devido nesta execução (transição ok→breach ou lembrete de 60 min)".
-- NÃO comprova emissão do sinal, processamento da notificação nem entrega
-- do e-mail (fechamento §1.3). `heartbeat_pinged` é NULLABLE, sem default:
-- NULL = resultado do ping não registrado; true = ping confirmado enviado;
-- false = ping tentado (retentativas esgotadas) e falho (fechamento §1.2A).
--
-- O papel é só-leitura em todo o resto: o único write dele é nesta tabela
-- (SELECT/INSERT/DELETE + UPDATE só de `heartbeat_pinged`). Nenhum DML em
-- tabelas de negócio; nenhuma coluna com PII é concedida (ver a matriz
-- abaixo — explicitamente NÃO concedidos: `pgboss.job.data`,
-- `pgboss.schedule.data/options`, `pgboss.instance.workers/metrics/config/
-- host/pid`, `pgboss.warning.message`, `app.audit_log.actor_id/actor_type/
-- request_id`, `app.organizations.name`, nada de `app.contacts` nem de
-- `app.import_*`).
--
-- NOTA DE POSICIONAMENTO (verificado empiricamente em 2026-12-08): os
-- grants sobre o schema `pgboss` (USAGE + SELECT por coluna em job,
-- instance, schedule, warning) NÃO estão nesta migration — o schema
-- `pgboss` só passa a existir depois que o PgBoss roda em
-- `packages/db/scripts/migrate.ts` (`boss.start()`), ou seja, DEPOIS
-- das migrations Drizzle; um GRANT sobre ele aqui falha em banco novo
-- com `schema "pgboss" does not exist` (3F000, `db:reset`). Eles vivem
-- em `migrate.ts`, logo após o bloco de grants do `pgboss` já existente
-- (worker/app), no mesmo padrão — e são reaplicados a cada `db:migrate`
-- (GRANT é idempotente). Sem `ALTER DEFAULT PRIVILEGES` para o monitor:
-- tabelas futuras do `pgboss` nascem sem acesso a ele (fail-closed); a
-- matriz de colunas acima é o teto, não o piso.
--
-- RLS da tabela de estado, no padrão da 0023 para tabelas em `ops`:
-- ENABLE sem FORCE (o dono — migrador — contorna as policies, o que
-- mantém as funções de manutenção funcionando) + policy como defesa em
-- profundidade; sem policy para outro papel, o padrão do RLS é negar.
-- Nenhum DML direto a app/worker (neutralização no padrão 0021:123–129).
--
-- D-4 (opção A APROVADA — EXCEÇÃO DELIBERADA G-21/M7): a policy
-- `organizations_monitor_select` é a única policy `USING (true)` do
-- projeto. Propósito único: enumerar organizações para o check M7
-- (erased sem intenção), que precisa ser global — nenhuma outra tabela
-- de `app` ganha policy desse tipo sem decisão explícita. `app.organizations`
-- tem FORCE RLS; a policy `USING (true)` para o papel funciona sob FORCE
-- RLS (verificado empiricamente como o papel). O grant é só da coluna
-- `id`: o monitor não lê `name` nem nenhum outro atributo da org.
--
-- Parte gerada por `drizzle-kit generate` a partir de packages/db/src/schema.ts
-- (tabela + índice), seguida da parte manual (COMMENT, RLS, policy, revokes,
-- grants), no padrão da 0023.
CREATE TABLE "ops"."monitor_check_runs" (
	"run_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"verdict" text NOT NULL,
	"checks" jsonb NOT NULL,
	"heartbeat_pinged" boolean,
	"alert_due" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_check_runs_verdict" CHECK ("ops"."monitor_check_runs"."verdict" in ('ok', 'breach', 'error'))
);
--> statement-breakpoint
CREATE INDEX "monitor_check_runs_checked_at_idx" ON "ops"."monitor_check_runs" USING btree ("checked_at" DESC NULLS LAST);
--> statement-breakpoint
COMMENT ON COLUMN ops.monitor_check_runs.alert_due IS
  'true = o executor decidiu que um sinal de breach e devido (transicao ou lembrete 60min). Nao comprova emissao do sinal, processamento da notificacao nem entrega do e-mail.';
--> statement-breakpoint
-- RLS da tabela de estado — ENABLE, sem FORCE, como defesa em profundidade
-- (não como exceção ao guarda, que cobre só `app`). Sem policy para
-- INSERT/UPDATE/DELETE, o padrão do RLS é negar o comando a qualquer papel
-- que não seja o dono.
ALTER TABLE ops.monitor_check_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS monitor_check_runs_all ON ops.monitor_check_runs;
--> statement-breakpoint
CREATE POLICY monitor_check_runs_all ON ops.monitor_check_runs FOR ALL
  TO retorna_monitor USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Neutralização (padrão 0021:123–129): a tabela em `ops` já nasce sem DML
-- concedido a app/worker (a 0001:41 só cobre `app`); os REVOKEs abaixo são
-- defesa em profundidade. Nenhuma concessão a app/worker segue.
REVOKE ALL ON ops.monitor_check_runs FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ops.monitor_check_runs FROM retorna_app, retorna_worker;
--> statement-breakpoint
-- Único write do papel de monitor (D-3, alternativa A): estado da própria
-- execução. UPDATE restrito à coluna `heartbeat_pinged` (fechamento §1.2A).
GRANT SELECT, INSERT, DELETE ON ops.monitor_check_runs TO retorna_monitor;
--> statement-breakpoint
GRANT UPDATE (heartbeat_pinged) ON ops.monitor_check_runs TO retorna_monitor;
--> statement-breakpoint
-- USAGE nos schemas lidos pelo monitor (M1–M7).
GRANT USAGE ON SCHEMA app, ops TO retorna_monitor;
--> statement-breakpoint
-- Grants por coluna (Adendo de Precisão, ponto 1 — matriz de privilégios
-- mínimos por coluna). Só as colunas que M1–M7 leem; nada de PII.
-- A parte `pgboss` da matriz vive em `migrate.ts` (ver o cabeçalho).
GRANT SELECT (erased_contact_id, source, status, created_at) ON app.file_purge_intents TO retorna_monitor;
--> statement-breakpoint
GRANT SELECT (entity_id, created_at, metadata, action, entity_type) ON app.audit_log TO retorna_monitor;
--> statement-breakpoint
GRANT SELECT (id) ON app.organizations TO retorna_monitor;
--> statement-breakpoint
-- M1 global sem loop por org: a função já é SECURITY DEFINER (0023).
GRANT EXECUTE ON FUNCTION app.list_pending_purge_orgs() TO retorna_monitor;
--> statement-breakpoint
-- FLAG 1 (autorização CTO 2026-12-08 ~21:52): `app.current_organization_id()`
-- é INVOKER e o EXECUTE estava concedido só a `retorna_app`/`retorna_worker`
-- (0001:23), mas as policies de `app.audit_log` e `app.file_purge_intents`
-- a usam — sem ele, M7 falha com 42501 e o executor fail-closes em 100%
-- das execuções. Privilégio mínimo: só executa a função de contexto
-- (lê o GUC); nenhum acesso a dados além do que a matriz já concede.
GRANT EXECUTE ON FUNCTION app.current_organization_id() TO retorna_monitor;
--> statement-breakpoint
-- D-4 (opção A APROVADA): policy dedicada para o monitor enumerar orgs
-- (M7). EXCEÇÃO DELIBERADA G-21/M7 — ver o cabeçalho desta migration.
-- `app.organizations` tem FORCE RLS; a policy USING (true) para um único
-- papel funciona sob FORCE RLS. Nenhuma policy existente é alterada.
DROP POLICY IF EXISTS organizations_monitor_select ON app.organizations;
--> statement-breakpoint
CREATE POLICY organizations_monitor_select ON app.organizations FOR SELECT
  TO retorna_monitor USING (true);
