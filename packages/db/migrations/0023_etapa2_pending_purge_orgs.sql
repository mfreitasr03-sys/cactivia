-- Etapa 2.7c-3, B1/X1 (PR 2.7c-3-b1-x1): mecanismo de descoberta de orgs
-- com intenções de expurgo pendentes (D-B1-2, alternativa C, APROVADA COM
-- CONDIÇÕES DE VALIDAÇÃO TÉCNICA em 2026-12-08; implementação autorizada
-- por D-B1-1 em 2026-12-08).
--
-- Tabela-registro derivada `ops.pending_purge_orgs` + função de descoberta
-- `app.list_pending_purge_orgs()` (SECURITY DEFINER, sem dependência de GUC)
-- + função de manutenção `app.refresh_pending_purge_org()` (SECURITY DEFINER,
-- dependente de GUC validado) + `CREATE OR REPLACE` em F1 (0021) e G1 (0022)
-- SÓ para acrescentar a chamada à manutenção (corpo, assinatura, grants e
-- retornos no caminho de sucesso não mudam; o modo de falha ganha o aborto
-- por falha da manutenção — fail-closed; D-B1-2 §5.6.7).
--
-- A tabela vive em `ops`, não em `app` (opção (ii) de §5.6.8): o guarda
-- global de RLS (`rls.int.test.ts`) verifica só `app` e continua intacto e
-- verde, sem exceção. RLS ENABLE sem FORCE + policy como defesa em
-- profundidade; FORCE na tabela-registro é PROIBIDO (com FORCE, o dono
-- ficaria sujeito à policy e a descoberta falharia como a alternativa A,
-- BL-1). Nenhum DML direto a app/worker (neutralização no padrão
-- 0021:123–129); os únicos acessos são pelas duas funções, como dona.
--
-- Backfill: esta migration NÃO lê `app.file_purge_intents` (roda como
-- migrador sem GUC e a tabela tem FORCE RLS — a leitura falharia). A tabela
-- nasce vazia e é preenchida pela manutenção chamada por W1/G1/F1 nas
-- transações seguintes; intenções pendentes preexistentes são reconciliadas
-- pelo CLI do migrador com GUC por org (`reconcile-pending-purge-orgs`,
-- especificação §5.6.3-C (3)) — nunca por bypass.
--
-- Parte gerada por `drizzle-kit generate` a partir de packages/db/src/schema.ts
-- (tabela), seguida da parte manual (RLS, policy, revokes, funções,
-- CREATE OR REPLACE em F1/G1), no padrão da 0021.
CREATE TABLE IF NOT EXISTS "ops"."pending_purge_orgs" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"oldest_pending_at" timestamp with time zone NOT NULL,
	"pending_jobs" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_purge_orgs_pending_jobs" CHECK ("ops"."pending_purge_orgs"."pending_jobs" >= 0)
);
--> statement-breakpoint
-- RLS da tabela-registro — ENABLE, sem FORCE, como defesa em profundidade
-- (não como exceção ao guarda, que cobre só `app`). Sem FORCE, o dono
-- (migrador) contorna as policies — é o mecanismo que faz as funções
-- funcionarem. A policy permanece: se um grant direto for concedido por
-- engano no futuro, a leitura sem GUC lança (fail-closed) e com GUC só vê
-- a própria org. Sem policy para INSERT/UPDATE/DELETE, o padrão do RLS é
-- negar o comando a qualquer papel que não seja o dono.
ALTER TABLE ops.pending_purge_orgs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS pending_purge_orgs_select ON ops.pending_purge_orgs;
--> statement-breakpoint
CREATE POLICY pending_purge_orgs_select ON ops.pending_purge_orgs FOR SELECT
  USING (organization_id = app.current_organization_id());
--> statement-breakpoint
-- Neutralização dos default privileges (MÉDIO-1, padrão 0021:123–129):
-- a 0001:41 só cobre tabelas criadas em `app`, então a tabela em `ops`
-- já nasce sem DML concedido a app/worker; os REVOKEs abaixo são defesa em
-- profundidade. Nenhuma concessão a app/worker segue.
REVOKE ALL ON ops.pending_purge_orgs FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ops.pending_purge_orgs FROM retorna_app, retorna_worker;
--> statement-breakpoint
-- Função de descoberta (T-B1-2-T1/T5, cond. 1/5/6): SECURITY DEFINER, dona
-- migrador, UM único SELECT na tabela-registro (qualificada como
-- `ops.pending_purge_orgs`, fora do `search_path`), sem parâmetro, sem
-- escrita, sem transição de estado, sem leitura de GUC. Retorna só
-- agregados (ids, timestamps, contagens) — nenhuma PII. As colunas são
-- qualificadas com o alias `p` porque os nomes colidem com os parâmetros
-- de saída do RETURNS TABLE.
CREATE OR REPLACE FUNCTION app.list_pending_purge_orgs()
RETURNS TABLE (organization_id uuid, oldest_pending_at timestamptz, pending_jobs int)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
  SELECT p.organization_id, p.oldest_pending_at, p.pending_jobs
    FROM ops.pending_purge_orgs p
   ORDER BY p.oldest_pending_at, p.organization_id;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.list_pending_purge_orgs() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.list_pending_purge_orgs() TO retorna_worker;
--> statement-breakpoint
-- Função de manutenção (ALTO-1, T-B1-2-T5, cond. 6/7): SECURITY DEFINER,
-- dona migrador, sem parâmetro. Não recebe org (deriva do GUC), não recebe
-- estado ou contagens (recomputa a partir das intenções). Passo 0: GUC —
-- lança RETORNA_TENANT_CONTEXT_MISSING sem contexto, antes de qualquer
-- escrita. Passo 1: trava consultiva por org, tomada por ÚLTIMO (depois de
-- todas as travas da transação chamadora) e sempre na mesma ordem.
-- Passo 2: recompute sob FORCE RLS com o GUC do chamador + filtro explícito
-- `AND organization_id = v_org` (defesa em profundidade além da policy).
-- Passo 3: escrita por recompute (idempotente e auto-curativo) ou remoção
-- da linha quando não há mais `pending`. Passo 4: retorno jsonb observável.
-- Atomicidade: chamada dentro da mesma transação que cria ou resolve a
-- intenção; se falhar, a transação inteira sofre rollback (fail-closed).
CREATE OR REPLACE FUNCTION app.refresh_pending_purge_org()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_org uuid;
  v_count int := 0;
  v_oldest timestamptz;
BEGIN
  -- Passo 0: contexto de tenant — falha fechada, antes de qualquer escrita.
  v_org := app.current_organization_id();

  -- Passo 1: trava consultiva por org (por último, após as travas do chamador).
  PERFORM pg_advisory_xact_lock(hashtext('pending_purge_org:' || v_org::text));

  -- Passo 2: recompute sob FORCE RLS com o GUC do chamador. O filtro
  -- explícito confina o agregado à org do GUC além da policy.
  SELECT COUNT(DISTINCT import_job_id), MIN(created_at)
    INTO v_count, v_oldest
    FROM app.file_purge_intents
   WHERE status = 'pending' AND organization_id = v_org;

  -- Passo 3: escrita por recompute; sem `pending`, a org some do registro.
  IF v_count > 0 THEN
    INSERT INTO ops.pending_purge_orgs (organization_id, oldest_pending_at, pending_jobs, updated_at)
    VALUES (v_org, v_oldest, v_count, now())
    ON CONFLICT (organization_id) DO UPDATE
      SET oldest_pending_at = EXCLUDED.oldest_pending_at,
          pending_jobs = EXCLUDED.pending_jobs,
          updated_at = EXCLUDED.updated_at;
    RETURN jsonb_build_object('outcome', 'refreshed', 'organization_id', v_org,
      'pending_jobs', v_count, 'oldest_pending_at', v_oldest);
  ELSE
    DELETE FROM ops.pending_purge_orgs WHERE organization_id = v_org;
    RETURN jsonb_build_object('outcome', 'cleared', 'organization_id', v_org,
      'pending_jobs', 0, 'oldest_pending_at', null);
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.refresh_pending_purge_org() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.refresh_pending_purge_org() TO retorna_app;
--> statement-breakpoint
-- F1 (0021) com a chamada à manutenção acrescentada (D-B1-2 §5.6.7):
-- só o passo 6 muda; lógica, assinatura, grants e retornos no caminho
-- de sucesso não mudam. O modo de falha ganha o aborto por falha da
-- manutenção (fail-closed).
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

  -- Passo 6 (B1/X1, migration 0023): manutenção do registro de
  -- descoberta na MESMA transação do expurgo. O recompute reflete a
  -- transição das intenções feita no passo 4. Se a manutenção falhar,
  -- a transação aborta e a intenção segue `pending` (fail-closed) — o
  -- próximo tique retenta. A chamada roda como migrador (SECURITY
  -- DEFINER encadeado): nenhum EXECUTE direto ao worker é necessário.
  PERFORM app.refresh_pending_purge_org();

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
--> statement-breakpoint
-- G1 (0022) com a chamada à manutenção acrescentada (D-B1-2 §5.6.7):
-- só o passo 7 muda; o resto não muda.
CREATE OR REPLACE FUNCTION app.record_gate_purge_intent(p_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_catalog
AS $$
DECLARE
  v_org uuid;
  v_ctx uuid;
  v_status text;
  v_staging int := 0;
  v_files int := 0;
  v_inserted boolean := false;
BEGIN
  -- Passo 1: contexto de tenant — falha fechada, antes de qualquer
  -- leitura ou escrita (mesmo padrão de F1, T-M1-24).
  v_ctx := app.current_organization_id();

  -- Passo 2: job visível sob RLS, travado (serializa com F1). Job de outra
  -- org ou inexistente => recusa, sem insert.
  SELECT organization_id, status INTO v_org, v_status
    FROM app.import_jobs WHERE id = p_job_id FOR UPDATE;
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused_job_not_found', 'sqlstate', 'P0002');
  END IF;

  -- Passo 3 (C-1): isolamento organizacional ANTES de qualquer escrita.
  -- A comparação é direta (não é verificação de membership de usuário — o
  -- worker não tem user_id — nem uma asserção sobre RLS). A leitura do passo
  -- 2 é filtrada pelo RLS (ver nota acima); a comparação permanece como
  -- defesa-em-profundidade.
  IF v_org IS DISTINCT FROM v_ctx THEN
    RETURN jsonb_build_object('outcome', 'refused_wrong_organization', 'sqlstate', '42501');
  END IF;

  -- Passo 4: só jobs concluídos recebem intenção `gate`.
  IF v_status <> 'completed' THEN
    RETURN jsonb_build_object('outcome', 'refused_non_terminal');
  END IF;

  -- Passo 5: contagens derivadas internamente — nada vem do chamador.
  SELECT count(*)::int INTO v_staging FROM app.import_rows
   WHERE import_job_id = p_job_id AND status = 'erasure_suppressed';
  SELECT count(*)::int INTO v_files FROM app.import_files
   WHERE import_job_id = p_job_id;

  -- Passo 6: insert idempotente. A intenção `gate` é única por job
  -- (UNIQUE NULLS NOT DISTINCT com erased_contact_id NULL).
  INSERT INTO app.file_purge_intents
    (organization_id, import_job_id, erased_contact_id, request_ref, source, status,
     staging_rows_matched, files_present, inconclusive)
  VALUES (v_org, p_job_id, NULL, NULL, 'gate', 'pending', v_staging, v_files, false)
  ON CONFLICT DO NOTHING
  RETURNING true INTO v_inserted;

  -- Passo 7 (B1/X1, migration 0023): manutenção do registro de
  -- descoberta na MESMA transação da intenção `gate`. Recompute
  -- idempotente (não depende de v_inserted); se falhar, a transação
  -- aborta e a consolidação falha fechado, sem intenção órfã de registro.
  PERFORM app.refresh_pending_purge_org();

  IF v_inserted THEN
    RETURN jsonb_build_object(
      'outcome', 'recorded',
      'stagingRowsMatched', v_staging, 'filesPresent', v_files);
  END IF;
  RETURN jsonb_build_object(
    'outcome', 'already_exists',
    'stagingRowsMatched', v_staging, 'filesPresent', v_files);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.record_gate_purge_intent(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.record_gate_purge_intent(uuid) TO retorna_worker;
