-- Etapa 2.7c-3, PR 2.7c-3b (W1/S1/G1/A1): função controlada de registro de
-- intenção de origem `gate` (decisão D-2, alternativa B — CTO, 2026-12-08).
--
-- A consolidação (worker) precisa registrar a intenção quando conclui com
-- linhas suprimidas pelo gate (G1), mas o worker NÃO tem INSERT em
-- app.file_purge_intents (0021:127–133) — e a decisão D-2 DESCARTA o grant
-- INSERT direto (o worker poderia forjar intenções `erasure`, isto é, criar
-- autorizações de purge). A função é a menor alteração segura: recebe SÓ o
-- identificador do job e deriva organização e contagens internamente, com
-- literais fixos `source='gate'` / `status='pending'` — não existe parâmetro
-- nem caminho de código que produza `source='erasure'` ou
-- `status='completed'` por ela.
--
-- Segurança (mesmo padrão de F1, com as correções C-1–C-4 da revisão M1/F1):
-- - SECURITY DEFINER + SET search_path = app, pg_catalog; sem SQL dinâmico;
-- - passo 1: app.current_organization_id() lança
--   RETORNA_TENANT_CONTEXT_MISSING sem contexto, antes de qualquer escrita;
-- - passo 2: job visível sob RLS (FORCE RLS em import_jobs: com SECURITY
--   DEFINER o RLS NÃO é ignorado — A-1 — um job de outra org é
--   indistinguível de job inexistente; recusa observável:
--   refused_job_not_found, P0002). A trava FOR UPDATE serializa com F1, que
--   trava a mesma linha antes de expurgar;
-- - passo 3: isolamento organizacional por comparação com o contexto
--   (defesa-em-profundidade; refused_wrong_organization, 42501);
-- - passo 4: só jobs `completed` recebem intenção `gate` (G1 dispara na
--   conclusão; o UPDATE para `completed` já correu na mesma transação do
--   chamador);
-- - passo 5: contagens derivadas internamente (linhas `erasure_suppressed`
--   e partes do job) — o chamador não fornece contagens;
-- - passo 6: INSERT idempotente (UNIQUE NULLS NOT DISTINCT torna a intenção
--   `gate` única por job; erased_contact_id/request_ref são NULL — a
--   intenção `gate` não conhece o contato);
-- - recusa é DESFECHO, não erro (padrão C-2 de F1): recusas retornam jsonb,
--   sem efeito parcial — nenhum insert, nenhuma transição, nenhum marcador.
--
-- Sem mudança de schema: nenhuma tabela, coluna, índice, policy ou grant de
-- tabela é alterado. O snapshot 0022 é idêntico ao 0021 (só id/prevId mudam).
-- Reexecução segura: CREATE OR REPLACE FUNCTION + REVOKE/GRANT idempotentes.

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
