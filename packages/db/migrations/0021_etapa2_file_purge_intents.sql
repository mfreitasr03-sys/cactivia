-- Etapa 2.7c-3, M1 (preparação): tabela de intenções de expurgo + função F1.
-- Escopo: SÓ estrutura (tabela, função, RLS, grants/revokes). Não implementa
-- W1/S1/A1/B1/X1, snapshot, abandono automático nem o executor D-4 completo.
-- F1 (obrigação contratual de retenção) = Não (resposta factual de Marlon,
-- 2026-12-08): A+ vale incondicionalmente; a ressalva V1 permanece como
-- gatilho futuro e não altera esta migration.
--
-- Correções de segurança aplicadas (revisão M1/F1, 2026-12-08):
-- C-1 isolamento organizacional como PRIMEIRO passo de F1, por comparação com
--     app.current_organization_id(), sem depender de RLS e sem membership de
--     usuário (o worker não tem user_id). DESVIO DOCUMENTADO sobre o plano:
--     com FORCE RLS em import_jobs, SECURITY DEFINER NÃO ignora o RLS — o
--     SELECT do passo 0 é filtrado pelo contexto do chamador e um job de
--     outra org é indistinguível de job inexistente (recusa observável:
--     refused_job_not_found; ver nota no passo 0). O isolamento é garantido
--     pelo próprio RLS (F1 não vê nem toca dados de outra org — T-M1-23); a
--     comparação permanece como defesa-em-profundidade e o código
--     refused_wrong_organization (42501, C-2) permanece no código para o caso
--     de relaxamento futuro do RLS. NÃO foi usado `row_security = off` (a
--     consulta erra sob FORCE) nem NO FORCE/BYPASSRLS (fora do escopo);
-- C-2 recusas padronizadas refused_wrong_organization e refused_job_not_found,
--     sem efeito parcial; mecanismo conforme §5.2 passo 3: a recusa é um
--     DESFECHO, não um erro — F1 RETORNA o código em jsonb (não lança
--     exceção); os SQLSTATEs padronizados (42501 / P0002) são preservados no
--     campo `sqlstate` do retorno. Sem contexto de tenant, é
--     app.current_organization_id() que lança erro (T-M1-24), antes de
--     qualquer DELETE;
-- C-3 testes T-M1-12 corrigido + T-M1-23–T-M1-25 (ver arquivos de teste);
-- C-4 seis controles demonstrados por tipo de evidência (plano §12).
-- D-6.6: GRANT EXECUTE de F1 para retorna_app E retorna_worker.
--
-- Parte gerada por `drizzle-kit generate` a partir de packages/db/src/schema.ts
-- (tabela + FKs + índices), tornada re-executável (IF NOT EXISTS / DO blocks)
-- conforme a lição F1/M1 da 0019. As duas instruções de import_rows geradas
-- foram REMOVIDAS: o CHECK import_rows_status com 'erasure_suppressed' já
-- existe no banco desde a 0020; o diff era falso, causado pelo snapshot 0020
-- defasado — o snapshot 0021 corrige esse registro sem tocar no banco.
-- P1/P2: F1 grava o marcador em stats atomicamente, com a chave `file_purge`
-- (distinta dos literais da D12 §5 e do `stats.purged` do expurgo manual 2.5d).

CREATE TABLE IF NOT EXISTS "app"."file_purge_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"import_job_id" uuid NOT NULL,
	"erased_contact_id" uuid,
	"request_ref" text,
	"source" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"staging_rows_matched" integer NOT NULL,
	"files_present" integer NOT NULL,
	"inconclusive" boolean DEFAULT false NOT NULL,
	"completed_at" timestamp with time zone,
	"completed_files_deleted" integer,
	"completed_rows_deleted" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_purge_intents_org_job_source_contact" UNIQUE NULLS NOT DISTINCT("organization_id","import_job_id","source","erased_contact_id"),
	CONSTRAINT "file_purge_intents_source" CHECK ("app"."file_purge_intents"."source" in ('erasure', 'gate')),
	CONSTRAINT "file_purge_intents_status" CHECK ("app"."file_purge_intents"."status" in ('pending', 'completed', 'not_applicable')),
	CONSTRAINT "file_purge_intents_staging_rows" CHECK ("app"."file_purge_intents"."staging_rows_matched" >= 0),
	CONSTRAINT "file_purge_intents_files_present" CHECK ("app"."file_purge_intents"."files_present" >= 0),
	CONSTRAINT "file_purge_intents_completed_files" CHECK ("app"."file_purge_intents"."completed_files_deleted" is null or "app"."file_purge_intents"."completed_files_deleted" >= 0),
	CONSTRAINT "file_purge_intents_completed_rows" CHECK ("app"."file_purge_intents"."completed_rows_deleted" is null or "app"."file_purge_intents"."completed_rows_deleted" >= 0),
	CONSTRAINT "file_purge_intents_attempts" CHECK ("app"."file_purge_intents"."attempts" >= 0)
);
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'file_purge_intents_organization_id_organizations_id_fk') THEN
    ALTER TABLE "app"."file_purge_intents" ADD CONSTRAINT "file_purge_intents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organizations"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
--> statement-breakpoint
-- A validação da FK composta consulta app.import_jobs sob RLS (FORCE): sem
-- contexto de tenant na conexão do migrador, app.current_organization_id()
-- lança RETORNA_TENANT_CONTEXT_MISSING e o ADD falha. A tabela está vazia
-- (nada a validar), então o RLS de import_jobs é desligado e religado dentro
-- desta transação apenas para o ADD; o estado final é idêntico ao anterior.
ALTER TABLE app.import_jobs DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'file_purge_intents_job_fk') THEN
    ALTER TABLE "app"."file_purge_intents" ADD CONSTRAINT "file_purge_intents_job_fk" FOREIGN KEY ("organization_id","import_job_id") REFERENCES "app"."import_jobs"("organization_id","id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE app.import_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.import_jobs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "file_purge_intents_org_status_created_idx" ON "app"."file_purge_intents" USING btree ("organization_id","status","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "file_purge_intents_org_job_status_idx" ON "app"."file_purge_intents" USING btree ("organization_id","import_job_id","status");
--> statement-breakpoint
ALTER TABLE app.file_purge_intents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app.file_purge_intents FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS file_purge_intents_select ON app.file_purge_intents;
--> statement-breakpoint
CREATE POLICY file_purge_intents_select ON app.file_purge_intents FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY IF EXISTS file_purge_intents_insert ON app.file_purge_intents;
--> statement-breakpoint
CREATE POLICY file_purge_intents_insert ON app.file_purge_intents FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY IF EXISTS file_purge_intents_update ON app.file_purge_intents;
--> statement-breakpoint
CREATE POLICY file_purge_intents_update ON app.file_purge_intents FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
--> statement-breakpoint
DROP POLICY IF EXISTS file_purge_intents_delete ON app.file_purge_intents;
--> statement-breakpoint
CREATE POLICY file_purge_intents_delete ON app.file_purge_intents FOR DELETE
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Neutraliza o ALTER DEFAULT PRIVILEGES da 0001:41 (que concede
-- SELECT/INSERT/UPDATE/DELETE em tabelas futuras a app/worker) e o acesso
-- público padrão; em seguida, concessões estreitas por papel. Nenhum papel de
-- execução recebe DELETE nesta tabela nem em import_files/import_rows.
REVOKE ALL ON app.file_purge_intents FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON app.file_purge_intents FROM retorna_app, retorna_worker;
--> statement-breakpoint
GRANT SELECT, INSERT ON app.file_purge_intents TO retorna_app;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, completed_at, completed_files_deleted, completed_rows_deleted, attempts, last_error, updated_at) ON app.file_purge_intents TO retorna_worker;
--> statement-breakpoint
-- F1: expurgo dos bytes e das linhas restantes de UM job, sob intenção
-- pendente. SECURITY DEFINER porque nenhum papel de execução tem DELETE em
-- import_files (0007:230 REVOKE ALL; 0015). Transação única: recusa não
-- produz exclusão parcial nem alteração de estado. Não toca dados canônicos,
-- declarações, atestações, audit_log, supressões nem ops.idempotency_keys.
CREATE OR REPLACE FUNCTION app.purge_import_job_files(p_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_org uuid;
  v_ctx uuid;
  v_status text;
  v_completed_at timestamptz;
  v_pending int;
  v_files int := 0;
  v_rows int := 0;
  v_completed int := 0;
  v_not_applicable int := 0;
BEGIN
  -- Passo 0: trava o job e lê organização, estado e marcador terminal.
  -- NOTA (correção sobre o plano §5.2): a premissa "SECURITY DEFINER ignora
  -- RLS" NÃO vale com FORCE RLS — a leitura é filtrada pelo contexto do
  -- chamador mesmo dentro da função (verificado empiricamente: com
  -- `row_security = off` a consulta ERRA — "query would be affected by
  -- row-level security policy" — e a única saída seria NO FORCE em
  -- import_jobs ou BYPASSRLS ao migrador, ambas fora do escopo da M1).
  -- Consequência: um job de outra organização é indistinguível de job
  -- inexistente para F1 (o SELECT não o vê) e a recusa observável é
  -- refused_job_not_found — o mesmo comportamento de D12/erase_contact (0019)
  -- para contato de outra org. O isolamento NÃO depende da comparação abaixo:
  -- ele é garantido pelo próprio RLS (F1 não vê nem toca dados de outra org —
  -- provado por T-M1-23); a comparação do passo 1 permanece como
  -- defesa-em-profundidade (dispararia se o RLS fosse relaxado) e preserva o
  -- código refused_wrong_organization (C-2) no código.
  SELECT organization_id, status, completed_at INTO v_org, v_status, v_completed_at
    FROM app.import_jobs WHERE id = p_job_id FOR UPDATE;
  IF v_org IS NULL THEN
    -- Recusa como desfecho (§5.2 passo 3), não erro: SQLSTATE padronizado
    -- preservado no retorno.
    RETURN jsonb_build_object('outcome', 'refused_job_not_found', 'sqlstate', 'P0002');
  END IF;

  -- Passo 1 (C-1): isolamento organizacional ANTES de qualquer DELETE.
  -- A comparação é direta (não é verificação de membership de usuário — o
  -- worker não tem user_id — nem uma asserção sobre RLS). A leitura do passo
  -- 0 é filtrada pelo RLS (ver nota acima); a comparação permanece como
  -- defesa-em-profundidade. app.current_organization_id() lança erro sem
  -- contexto de tenant (falha fechada).
  v_ctx := app.current_organization_id();
  IF v_org IS DISTINCT FROM v_ctx THEN
    RETURN jsonb_build_object('outcome', 'refused_wrong_organization', 'sqlstate', '42501');
  END IF;

  -- Passo 2: revalidação — estado terminal com marcador confiável
  -- (`completed`, ou `failed` com completed_at, isto é, failed-worker;
  -- `failed`-web e `canceled` não têm marcador confiável e são recusados)
  -- e ao menos uma intenção pendente (a intenção é a confirmação da exclusão).
  IF NOT (v_status = 'completed' OR (v_status = 'failed' AND v_completed_at IS NOT NULL)) THEN
    RETURN jsonb_build_object('outcome', 'refused_non_terminal');
  END IF;
  SELECT count(*)::int INTO v_pending FROM app.file_purge_intents
   WHERE organization_id = v_org AND import_job_id = p_job_id AND status = 'pending';
  IF v_pending = 0 THEN
    RETURN jsonb_build_object('outcome', 'refused_unconfirmed');
  END IF;

  -- Passo 3: expurgo dos bytes e das linhas restantes do job. O filtro por
  -- organização é defesa em profundidade (a FK já garante que os arquivos e
  -- as linhas do job pertencem à organização do job).
  DELETE FROM app.import_files WHERE import_job_id = p_job_id AND organization_id = v_org;
  GET DIAGNOSTICS v_files = ROW_COUNT;
  DELETE FROM app.import_rows WHERE import_job_id = p_job_id AND organization_id = v_org;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  -- Passo 4: transição das intenções pendentes (só desta organização).
  IF v_files + v_rows > 0 THEN
    UPDATE app.file_purge_intents
       SET status = 'completed', completed_at = now(),
           completed_files_deleted = v_files, completed_rows_deleted = v_rows,
           updated_at = now()
     WHERE organization_id = v_org AND import_job_id = p_job_id AND status = 'pending';
    GET DIAGNOSTICS v_completed = ROW_COUNT;
  ELSE
    UPDATE app.file_purge_intents
       SET status = 'not_applicable', completed_at = now(),
           completed_files_deleted = 0, completed_rows_deleted = 0,
           updated_at = now()
     WHERE organization_id = v_org AND import_job_id = p_job_id AND status = 'pending';
    GET DIAGNOSTICS v_not_applicable = ROW_COUNT;
  END IF;

  -- Passo 5: marcador atômico em stats (P1/P2), mesma transação dos DELETEs.
  UPDATE app.import_jobs
     SET stats = coalesce(stats, '{}'::jsonb) || jsonb_build_object('file_purge', jsonb_build_object(
       'at', now(), 'filesDeleted', v_files, 'rowsDeleted', v_rows,
       'intentsCompleted', v_completed, 'intentsNotApplicable', v_not_applicable))
   WHERE id = p_job_id;

  RETURN jsonb_build_object(
    'outcome', 'purged',
    'filesDeleted', v_files,
    'rowsDeleted', v_rows,
    'intentsCompleted', v_completed,
    'intentsNotApplicable', v_not_applicable);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.purge_import_job_files(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.purge_import_job_files(uuid) TO retorna_app, retorna_worker;
