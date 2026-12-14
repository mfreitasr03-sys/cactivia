# Etapa 2.7c-3 — Expurgo de arquivos-fonte (W1/S1/G1/A1 + B1/X1)

Implementa o expurgo dos bytes de importação após a exclusão de contato
(D12), fechando a promessa do contrato D12 §5 (B3) em semântica: a exclusão
torna durável o registro dos jobs que ainda guardam bytes/staging do
titular (intenções `pending` em `app.file_purge_intents`), tenta o expurgo
síncrono dos jobs terminais (S1) e deixa o restante para o reconciliador
(A1). A decisão D-2 (CTO, 2026-12-08) autoriza a função controlada
`app.record_gate_purge_intent(p_job_id)` como única via do worker para
registrar intenções `gate` — **sem** `INSERT` direto em
`file_purge_intents` para `retorna_worker`.

**B1/X1 (PR `feat/etapa-2-7c-3-b1-x1`, D-B1-1 AUTORIZADA — implementação,
2026-12-08)**: o varredor automático B1 (tique pg-boss a cada 15 min,
descoberta por tabela-registro em `ops`) completa o expurgo das intenções
`pending` que S1 não alcançou (queda entre D12 e S1, job que só terminou
depois), e o CLI manual X1 cobre a recuperação operada. As intenções
continuam sendo a fonte de verdade; o varredor nunca toca contatos,
supressões, elegibilidade ou D12.

Fora do escopo: abandono, D-4, snapshot (V2), `failed`-web/`canceled`
(G-08), 2.7c-4/2.7c-5, produção, canal de alerta, runbook.

## Migrations

- **0021** (M1, PR #24) — tabela `app.file_purge_intents` (17 colunas;
  UNIQUE NULLS NOT DISTINCT por `(org, job, source, erased_contact_id)`;
  CHECKs de `source`/`status`), RLS ENABLE+FORCE com 4 policies por
  `organization_id = app.current_organization_id()`, grants (app
  SELECT+INSERT; worker SELECT + UPDATE de transição, sem INSERT/DELETE) e
  a função `app.purge_import_job_files(p_job_id)` (F1): trava o job
  `FOR UPDATE`, recusa `refused_non_terminal`/`refused_unconfirmed`/
  `refused_job_not_found`, apaga partes + staging do job, transiciona as
  intenções e grava o marcador atômico `stats.file_purge` com os
  contadores. EXECUTE para app e worker.
- **0022** — função controlada `app.record_gate_purge_intent(p_job_id)`
  (plano §3): só o id do job; deriva org e contagens internamente, com
  literais fixos `source='gate'`/`status='pending'` — não existe parâmetro
  nem caminho de código que produza `source='erasure'` ou
  `status='completed'`. `SECURITY DEFINER`, `SET search_path = app,
  pg_catalog`, sem SQL dinâmico. Passos: (1) `app.current_organization_id()`
  (lança `RETORNA_TENANT_CONTEXT_MISSING` sem contexto); (2) SELECT
  org/status do job `FOR UPDATE` sob FORCE RLS — invisível ⇒
  `refused_job_not_found`/`P0002`; (3) comparação `v_org IS DISTINCT FROM
  v_ctx` ⇒ `refused_wrong_organization`/`42501` (defesa-em-profundidade,
  inalcançável sob FORCE RLS — lição A-1 da M1); (4) `v_status <>
  'completed'` ⇒ `refused_non_terminal`; (5) contagens derivadas
  (`erasure_suppressed` e partes); (6) INSERT `ON CONFLICT DO NOTHING` ⇒
  `recorded`/`already_exists`. Recusa é desfecho (jsonb), não erro.
  Grants: `REVOKE ALL FROM PUBLIC`; `GRANT EXECUTE` somente a
  `retorna_worker`. Sem mudança de schema (snapshot 0022 idêntico ao 0021,
  só id/prevId).
- **0023** (B1/X1, D-B1-2 alternativa C) — tabela-registro
  `ops.pending_purge_orgs` (`organization_id` PK, `oldest_pending_at`,
  `pending_jobs` ≥ 0) + funções controladas + `CREATE OR REPLACE` em F1/G1
  só para acrescentar a chamada à manutenção. RLS ENABLE **sem FORCE** +
  1 policy (`organization_id = app.current_organization_id()`); sem
  policy de INSERT/UPDATE/DELETE (o padrão do RLS é negar); `REVOKE ALL`
  de PUBLIC e de app/worker — nenhum DML direto para app/worker.
  - `app.list_pending_purge_orgs()` — descoberta: `STABLE`, `SECURITY
    DEFINER`, `SET search_path = app, pg_catalog`, sem parâmetro, um único
    SELECT no registro ordenado por `oldest_pending_at, organization_id`.
    Não depende de GUC (o tique não tem contexto de org). EXECUTE só para
    `retorna_worker`.
  - `app.refresh_pending_purge_org()` — manutenção: `SECURITY DEFINER`,
    sem parâmetro. Passo 0: `app.current_organization_id()` (lança sem
    GUC, antes de escrever); passo 1: trava consultiva por org
    (`pg_advisory_xact_lock`); passo 2: recomputa `COUNT(DISTINCT
    import_job_id), MIN(created_at)` das `pending` da org; passo 3:
    `INSERT ... ON CONFLICT DO UPDATE` se > 0 (`refreshed`), senão DELETE
    da linha (`cleared`). EXECUTE só para `retorna_app`.
  - F1 (0021) e G1 (0022) recriadas com os corpos byte-exatos originais +
    `PERFORM app.refresh_pending_purge_org();` (F1 passo 6, G1 passo 7);
    W1 chama a manutenção em TS na mesma transação D12
    (`policy/erasure.ts`, após o INSERT das intenções, só quando o
    outcome é `'erased'`).
  - Sem backfill na migration (roda como migrador sem GUC e
    `file_purge_intents` tem FORCE RLS — a leitura falharia): a tabela
    nasce vazia; intenções preexistentes são reconciliadas pelo CLI do
    migrador com GUC por org (`reconcile:pending-purge-orgs`).

## W1 — intenções na transação de D12 (`packages/core/src/policy/erasure.ts`)

Por tentativa (antes de `app.erase_contact`):

1. **Pré-leitura fora da transação** — `readIdentity` (existente) e o
   **passo 1 em TS** (`discoverRawMatches`): lê as linhas não suprimidas
   dos jobs que têm ao menos uma coluna de identidade no mapa efetivo
   (declaração mais recente, senão o perfil do job) e casa os valores de
   `raw` com as normalizações da ingestão (`normalizeEmail` NFC+trim+
   lowercase; `normalizePhone` E.164, assume BR; `normalizeText` NFC,
   espaços colapsados). Job sem mapa não tem busca em `raw` — o passo 0
   continua valendo. Roda ANTES do hook `afterPreRead`: linhas inseridas
   pelo hook depois daqui só são vistas pela rede SQL.
2. **Dentro da transação** — locks consultivos de identidade
   (`pg_advisory_xact_lock(hashtext('import:'||chave))`, chaves
   `email:`/`phone:`/`ext:` em ordem lexicográfica, mesmo formato da 0019
   e da consolidação) e a **pré-leitura** (`preReadPurgeJobs`, uma única
   query): passo 0 (predicado da 0019 reutilizado: `contact_id` ou
   identidade em `normalized`) + **rede SQL** do passo 1 (aproximação por
   operações de string: `lower`/`btrim` para e-mail e `external_id`;
   dígitos para telefone, com e sem o prefixo 55; `external_id` sempre
   com `job.data_source_id = ref.ds`) + `id IN (tsMatched)`; por job:
   `staging_rows_matched` (união deduplicada por id de linha),
   `files_present` e `inconclusive` (EXISTS linha com código em
   `invalid_email`, `invalid_phone`, `external_id_too_long`,
   `identity_missing`, `occurred_at_missing` NÃO casada; linha com
   co-ocorrência de match não é inconclusiva).
3. **INSERT condicional** — só quando D12 retorna `'erased'`, na MESMA
   transação: uma intenção `pending` por job (`source='erasure'`, `ON
   CONFLICT DO NOTHING`). Outcome diferente ⇒ nenhuma intenção. COMMIT
   único com a exclusão.

**Agregado** (`FilePurgeAggregate`, computado DAS INTENÇÕES PERSISTIDAS
após S1, nunca do sinal transitório `v_files` da 0019): ≥1 intenção
`pending` ⇒ `'pending'`; sem `pending` mas ≥1 `inconclusive` ⇒
`'inconclusive'`; sem `pending`/inconclusivo e ≥1 intenção (`completed`
ou `not_applicable`) ⇒ `'completed'`; nenhuma intenção ⇒
`'not_applicable'`. `not_applicable` conta como resolvido: F1 só marca
assim quando não havia nada a expurgar.

## S1 — tentativa síncrona (`attemptSynchronousFilePurge`, em `erasure.ts`)

Após o COMMIT de D12 (a queda entre as fases é simulada em teste por
proxy de banco que falha a primeira leitura do S1 — SLOP-04c): lê as
intenções `pending` desta exclusão
(`source='erasure'`), filtra os jobs terminais em TS (`completed`, ou
`failed` com `completed_at`) e, por job, em transação própria com
`statement_timeout` próprio, chama F1. Sucesso ⇒ registra o evento
`import.erasure_purged` em transação **separada** (ator `user`, papel app;
se o evento falhar, o expurgo NÃO desfaz — o reconciliador completa
depois). Recusa/timeout ⇒ a intenção fica `pending` e a fase segue. A
fase nunca lança para o chamador: a exclusão já foi commitada e S1 não
pode desfazê-la. Log JSON por requisição (só ids/contagens, sem PII).
Retorna `{ attempted, purged, leftPending, eventsRecorded }`.

**Tetos** (`FILE_PURGE_S1_LIMITS`, fixados por medição — ver Benchmark):
total 10.000 ms, `statement_timeout` por job 10.000 ms, 10 jobs por
requisição.

## G1 — intenção `gate` na conclusão (`packages/core/src/imports/consolidate.ts`)

Após o UPDATE para `completed` e o `recordAudit(import.completed)`, se
`stats.erasureSuppressed > 0`: `select app.record_gate_purge_intent(...)`
na mesma transação (contexto `app.organization_id` já definido por
`runIdempotent`). `recorded`/`already_exists` ⇒ segue; `refused_*` ⇒ log
JSON (ids, sem PII) e segue — a recusa não aborta a conclusão. Erro de
execução (ex.: função inexistente) propaga: fail-closed (ordem
migrate-antes-do-deploy).

## A1 — evento e reconciliador (`packages/core/src/imports/purge.ts`)

- **Evento V4** `import.erasure_purged` (metadados: `filesDeleted`,
  `rowsDeleted`, `intentsCompleted`, `intentsNotApplicable`, `purgedAt`,
  `preserved: ['import_jobs','import_declarations',
  'permission_attestations','audit_log','canonicals','idempotency_keys']`,
  `justification`): gravado por S1 (ator `user`) e pelo reconciliador
  (ator `system`, via `auditDb`/worker).
- **Reconciliador**: `recordPendingPurgeAudits` (privada) também varre os
  jobs com marcador `stats->'file_purge'` (F1) sem o evento e o grava, com
  trava `FOR UPDATE` na linha do job e dedupe por consulta ao evento
  (mesmo padrão do `import.data_purged`). `purgeExpiredImportData` retorna
  também `erasurePurgedAuditsRecorded`.
- **Monitoramento**: `findErasedContactsWithoutIntent` (M7: eventos
  `contact.erased` sem intenção `erasure` correspondente) e
  `oldestPendingPurgeIntent` (count + `min(created_at)` das `pending`).

## B1 — varredor automático (`packages/core/src/imports/file-purge-sweep.ts`, `apps/worker/src/jobs/file-purge-sweep.ts`)

Tique pg-boss `retorna-file-purge-sweep` (fila com `expireInSeconds` 600,
`retryLimit` 1, `retryDelay` 60, `retryBackoff` true — recomendação D-B1-3
seguida, decisão pendente; schedule `*/15 * * * *` UTC, `missed: 'once'`,
registrado no `migrate` e re-registrado idempotente no `start()` do
worker). O worker é o timekeeper: `schedule: true` e handler da fila.

Por tique (`filePurgeSweepHandler`):

1. **Descoberta** — `listPendingPurgeOrgs()` (`select` da função de
   descoberta, sem `withTenant`, sem GUC). Falha na descoberta ⇒ o tique
   falha fechado, sem processar nenhuma org.
2. **Por org** (ordem `oldest_pending_at`): `sweepPendingPurges` lista as
   intenções `pending` agrupadas por job (mais antigas primeiro) e, por
   job, em transação própria com `statement_timeout` próprio, chama F1.
   Desfechos: `purged` (evento registrado logo depois, em transação
   separada — falha no evento não desfaz o expurgo; o reconciliador
   completa depois); `refused_non_terminal` ⇒ `skippedNonTerminal`;
   `refused_unconfirmed` ⇒ `skippedUnconfirmed`; `refused_job_not_found`
   ⇒ `refusedNotFound` + log de anomalia (a intenção segue `pending`,
   sem forçar `not_applicable` — D-B1-8); `refused_wrong_organization` ⇒
   `refusedWrongOrg` + log de anomalia. Exceção/timeout de F1 ⇒ `errors`
   + log + `recordPurgeAttempt` (só o código pg, nunca conteúdo).
3. **Reconciliação** ao fim de cada org (T7): o reconciliador A1 completa
   eventos faltantes sem duplicata.

**Tetos** (`FILE_PURGE_SWEEP_LIMITS`, fixados por medição — ver BM-1):
100 jobs por tique, orçamento total ~5 min (300.000 ms),
`statement_timeout` por job 10.000 ms. O orçamento é verificado antes de
cada job (inclusive o primeiro); o tique para ao estourar, e o restante
fica para o próximo tique — nunca parcial. Jobs `failed`-web/`canceled`
sem marcador terminal confiável seguem `pending` e visíveis (fail-closed,
G-08 não resolvido).

**Monitoramento** (`file-purge-sweep.ts`): M1 idade da `pending` mais
antiga (`oldestPendingPurgeIntent`); M2 profundidade da fila
(`getSweepQueueStats`); M3 sweeps `failed` (`listFailedSweepJobs`); M5
heartbeat do worker (`getSweepWorkerHeartbeat`, `pgboss.instance`).
M7 (`findErasedContactsWithoutIntent`) **só por consulta manual** como
padrão — o tique não a roda (D-B1-7). Sem canal de alerta (G-22): o
monitoramento não pode ser declarado "pronto".

**Ciclo de vida do schedule** (L1–L19): registro idempotente, `sent_on`
preservado no reinício (sem rajada de catch-up), duas instâncias não
duplicam a linha, fila ausente não derruba o boot, `missed: 'once'`
drena no retorno, `failed` não interfere no próximo tique,
encerramento gracioso (≤30 s conclui; >30 s não aborta a transação
original — a segunda entrega vira no-op), crash duro (SIGKILL) com
rollback total, `unschedule` com intenções intactas. Clock skew (L18)
não é testável localmente sem alterar o relógio do servidor — limitação
documentada, não PASS.

## X1 — recuperação manual (`packages/core/scripts/purge-imports.ts --erasure-pending`)

Modo `--erasure-pending` (o modo retenção 2.5d é preservado): exige
`--org` (exatamente uma, UUID válido) e `DATABASE_URL_WORKER`
(fail-closed sem eles); flags `--job`, `--limit` (padrão 100),
`--dry-run`. Só a conexão worker (o modo não carrega o esquema do
migrador); o reconciliador do registro roda na mesma conexão. Resumo
JSON em stdout (`executor: 'manual'`, `organizationId`, `jobsAttempted`,
`purged`, `skippedNonTerminal`, `skippedUnconfirmed`,
`refusedNotFound`, `errors`, `dryRun`) — sem PII. O dry-run lista os
candidatos sem expurgar, sem transicionar intenções e sem eventos.

**Reconciliação do registro** (`packages/core/scripts/reconcile-pending-purge-orgs.ts`,
papel migrador, `--org` repetível, `--dry-run`): compara o agregado
recomputado com a linha do registro por org; saída 0 se tudo em
sincronia, 1 se alguma org segue fora de sincronia. É o mecanismo de
backfill de intenções preexistentes (§5.6.3-C).

## Correção documental D12 §5 (D-1.7)

O contrato D12 §5 prometia, por job, os marcadores literais
`stats.erasurePurgePending` → `stats.erasurePurged` e o resultado
`filePurge: 'completed' | 'pending' | 'not_applicable'` por job
conhecido. **A promessa é cumprida em semântica, não nos literais**: o
invólucro da exclusão (`retorna_app`) não tem grant para escrever
`stats.*` no job, e o marcador pertence a F1, que o grava
atomicamente com os DELETEs. O equivalente implementado:

| Promessa D12 §5 | Equivalente 2.7c-3b |
|---|---|
| `stats.erasurePurgePending` por job | Intenção `pending` em `app.file_purge_intents` (`source='erasure'` ou `'gate'`), com `staging_rows_matched`, `files_present`, `inconclusive` |
| `stats.erasurePurged` por job | Marcador `stats.file_purge` de F1 (contadores) + transição da intenção para `completed`/`not_applicable` |
| `filePurge` por job no resultado | Agregado `filePurge` de 4 valores (`completed`/`pending`/`not_applicable`/`inconclusive`) computado das intenções persistidas após S1 |
| Confirmação do expurgo | Evento `import.erasure_purged` (V4), gravado por S1 ou pelo reconciliador |

Nenhum comportamento de D12 muda: a função 0019, seus desfechos e o
sinal transitório `v_files` permanecem como estavam; o agregado novo
apenas deixa de usá-lo. Os documentos externos de decisão (contrato D12,
refinamento, plano M1) não são editados por esta PR — a correção vive
neste documento, que é o registro do repo para a etapa.

## Decisões de implementação

- **Sem `file-purge.ts`**: a lógica compartilhada foi dividida conforme
  as fronteiras de módulo existentes — S1/agregado em
  `policy/erasure.ts` (parte da operação de exclusão; evita o primeiro
  ciclo de runtime policy↔imports, já que `imports` importa `policy` por
  valor e `policy` só importava `imports` por tipo) e
  reconciliador/M7/idade em `imports/purge.ts` (já allowlisted para
  `withTenant`). O plano permitia "file-purge.ts (novo) **ou** dentro de
  `purge.ts`".
- **Metadados V4 duplicados** (construtor em `erasure.ts` e em
  `purge.ts`, mesma forma): evita editar `audit/index.ts` (fora do
  inventário) e o ciclo entre módulos; a forma é definida aqui e
  assertada pelos testes nos dois caminhos.
- **Sem novos exports nos índices**: os testes importam
  `attemptSynchronousFilePurge`/`computeFilePurgeAggregate`/
  `IDENTITY_COLUMNS_BY_KIND` de `policy/erasure` e
  `findErasedContactsWithoutIntent`/`oldestPendingPurgeIntent` de
  `imports/purge` diretamente (a regra de fronteiras de módulo vale para
  `packages/core/src`, não para testes); `policy/index.ts` e
  `imports/index.ts` não foram tocados (fora do inventário).
- **Arrays em `unnest`**: o driver interpola array JS vazio como `()`
  (sintaxe inválida); os arrays são construídos elemento a elemento
  (`ARRAY[...]`, vazio ⇒ `ARRAY[]` tipado) — helpers `uuidArray`/
  `textArray`.
- **Resposta de F1**: a chave de desfecho é `outcome`, não `status`
  (`jsonb_build_object('outcome', 'purged', ...)`); S1 lê `outcome`.
- **D12 apaga o staging antes de F1**: `rowsDeleted` do evento é 0
  quando D12 já removeu as linhas casadas; F1 apaga o restante (linhas
  de terceiros + partes).
- **Varredura TS restrita a jobs com colunas de identidade**: o passo 1
  em TS só lê linhas de jobs cujo mapa efetivo tem ao menos uma coluna
  de identidade; o passo 0 e a rede SQL continuam valendo para todos.
- **`IDENTITY_COLUMNS_BY_KIND` espelha o catálogo**: teste de deriva
  confere a igualdade com `CONTACT_IDENTITY_FIELDS`/
  `ACTIVITY_IDENTITY_FIELDS` (`ingestion/catalog.ts`).

## Benchmark §9.4 (método D4: PostgreSQL 17.7 local, 5 reps/perfil)

Script efêmero (não commitado): D12 pequeno (2 canais), variando staging
do job (linhas casadas — apagadas por D12 — + linhas de terceiros —
apagadas por F1), partes de 64 KiB e nº de jobs. `msW1` = eraseContact
com S1 desativado pelo orçamento (D12 + pré-leitura + intenções);
`msS1` = `attemptSynchronousFilePurge` posterior (F1 por job + evento).

| Perfil | msW1 p50 (min–max) | msS1 p50 (min–max) | filePurge |
|---|---|---|---|
| staging-100 (1 job, 100+100 linhas, 1 parte) | 36,1 (32,2–82,3) | 9,4 (8,0–15,0) | completed |
| staging-5000 (1 job, 1.000+5.000 linhas, 10 partes) | 301,8 (284,9–420,0) | 129,3 (127,6–132,6) | completed |
| staging-11000 (1 job, 2.000+11.000 linhas, 20 partes) | 584,9 (576,6–597,6) | 276,0 (270,1–281,1) | completed |
| multi-job-5x2000 (5 jobs, 200+2.000 linhas, 5 partes) | 532,6 (512,7–598,8) | 265,2 (260,2–270,5) | completed |

Segunda execução (confirmação): staging-11000 W1 p50 596,9 / S1 p50
280,4; multi-job W1 p50 519,7 / S1 p50 261,1 (máx. S1 observado 407,4).

**Tetos fixados**: total S1 10.000 ms, `statement_timeout` por job
10.000 ms, 10 jobs/requisição — margem ≥24× sobre o pior S1 observado
(407 ms) e W1 máximo (644 ms) bem dentro do prazo total D12 de 25 s.
Limitação declarada: a pré-leitura é linear no staging do job; acima de
~13 mil linhas/job o custo não foi medido (a varredura TS já é restrita
a jobs com colunas de identidade).

## Benchmark BM-1 do varredor (método D4: PostgreSQL 17.7 local, 5 reps/perfil)

Script commitado (`packages/core/scripts/bench-file-purge-sweep.ts`,
`pnpm --filter @retorna/core bench:file-purge-sweep`): mede
`sweepPendingPurges` end-to-end por job (descoberta + F1 + evento +
reconciliação), com as contagens de expurgo verificadas em cada
repetição. 2026-12-08, PostgreSQL 17.7 local:

| Perfil | p50 | p95 | máx. |
|---|---|---|---|
| p100 (100 linhas, 1 parte 1 KiB) | ~17 ms | ~48 ms | ~48 ms |
| p1000 (1.000 linhas, 1 parte 100 KiB) | ~65 ms | ~66 ms | ~66 ms |
| p10000 (10.000 linhas, 2 partes 512 KiB) | ~550 ms | ~574 ms | ~574 ms |
| p100000 (100.000 linhas, 5 partes 4 MiB = 20 MiB) | ~5,3 s | ~5,7 s | ~5,7 s |
| tick-10x10k (10 jobs de 10.000 linhas) | ~5,4 s no total | — | — |

**Leitura**: o perfil D4 completo (100 mil linhas + 20 MB) custa ~5,3 s
por job — dentro do `statement_timeout` de 10 s por job, com ~4,5 s de
folga. Um tique com 10 jobs de 10 mil linhas leva ~5,4 s, muito dentro
do orçamento de ~5 min. Atenção: 100 jobs de 100 mil linhas num único
tique estourariam o orçamento (100 × 5,3 s > 300 s) — o tique para no
orçamento e o restante fica para o próximo tique, por desenho
(fail-closed, nunca parcial). **M-2 segue pendente**: BM-1 mede o DELETE
de expurgo do varredor, não os perfis D4 completos de W1/S1 (típico 97 /
pesado 9.035 / alto volume 19.715/19.215); os tetos atuais (10 s / 10 s /
10 jobs S1; 100 jobs / ~5 min / 10 s B1) não estão definitivamente
validados para produção.

## Testes

- **D2-01–D2-10** (`packages/db/test/gate-purge-intent.int.test.ts`,
  15 testes): reexecução segura, journal monotônico, snapshot idêntico,
  cross-tenant, manipulação de contexto, INSERT como worker recusado,
  sem contexto, contagens derivadas, idempotência, rollback, assinatura
  (só `p_job_id`), grants + chamada viva como app recusada, regressão M1.
- **F1–F3, F4, R6** (`packages/core/test/erasure.int.test.ts`, 10
  testes novos): intenção durável na mesma transação + `pending` em job
  não terminal + sem intenção quando não apaga; passo 1 em TS (e-mail
  com caixa/espaços, telefone sem E.164); rede SQL (linha inserida após
  a pré-leitura); inconclusiva (linha não casada com `invalid_email` ⇒
  agregado `inconclusive`); S1 em job terminal (agregado `completed`,
  arquivos apagados, evento V4); sem staging ⇒ `not_applicable`;
  orçamento S1 zerado ⇒ `pending`; `statement_timeout` de S1 (job
  travado) ⇒ `pending` e S1 posterior completa; queda simulada entre D12
  e S1 (proxy de banco falhando a primeira leitura do S1) ⇒ intenções
  `pending` e S1 posterior
  completa; espelho das colunas de identidade com o catálogo.
- **F5** (`packages/core/test/import-purge.int.test.ts`, 8 testes
  novos): G1 registra a intenção `gate`; sem supressão, nenhuma
  intenção; re-consolidação não duplica (D2-06 2ª metade); mensagem
  (jobA, orgB) ⇒ `job_not_found`, sem intenção e sem vazamento (D2-02
  2ª metade); reconciliador registra `import.erasure_purged` uma única
  vez; evento já registrado por S1 não é duplicado; M7
  (com/sem intenção); idade da intenção `pending` mais antiga.
- Baselines preservadas e regressão integral da PR B1/X1 (2026-12-08):
  unitários **348/348** (baseline pós-PR #25: 347/347; +1 teste de
  `queues.ts` da fila nova, nenhuma falha); integração **609/609**
  (baseline pós-PR #25: 541/541; +68 testes novos — 8 T-B1-2/migration
  0023, 29 do varredor, 14 do CLI X1, 17 do ciclo de vida do schedule —
  nenhuma falha, nenhuma regressão). `pnpm typecheck`, `pnpm lint` e
  `pnpm format:check` verdes.
- **T-B1-2-T1–T5 + migration 0023** (`packages/db/test/pending-purge-orgs.int.test.ts`,
  `packages/db/test/migration-0023.int.test.ts`, 8 testes): descoberta sem
  GUC com duas orgs (ordem por `oldest_pending_at`, org sem `pending`
  ausente, chamada como app negada); auditoria do corpo SQL da 0023
  (descoberta sem DML/SQL dinâmico, `search_path` fixo; manutenção só
  escreve no registro, com trava consultiva e filtro por org; F1/G1
  idênticas às de 0021/0022 exceto a chamada acrescentada); privilégios
  efetivos em catálogo (INSERT/UPDATE/SELECT falsos para o app na
  tabela-registro, EXECUTE só aos papéis corretos, PUBLIC 0); forma da
  tabela + guarda global de RLS + consistência registro × agregado real
  após W1, G1 e F1 (incluindo `not_applicable`, reexecução no-op e
  recompute após escrita perdida); contratos de GUC (manutenção lança sem
  GUC, sem escrever). Journal idx 23, `when` 1796725297165 > 1796715844138
  (0022), snapshot com `prevId` == id do snapshot 0022, reexecução segura.
- **B1-F1–F15, T0–T9, B1-C1–C5, M-T1/M-T2/M-T4**
  (`packages/core/test/file-purge-sweep.int.test.ts`, 29 testes): varredura
  por org, `not_applicable`, teto de 100 jobs, orçamento de tempo,
  `statement_timeout` com rollback total, reconciliação do registro,
  isolamento cross-tenant (dois tenants vivos), concorrência (trava `FOR
  UPDATE`), órfã (`refused_job_not_found`, anomalia, segue `pending`),
  M1/M2/M5. **T0 obrigatório**: D12 COMMIT → crash real (hook que lança
  após o COMMIT, antes de S1) → só o varredor roda → expurgo completo sem
  repetir a exclusão e sem intervenção manual.
- **X1-F1–F11 + CLI de reconciliação**
  (`packages/core/test/purge-imports-cli.int.test.ts`, 14 testes): o CLI
  é executado de verdade por subprocesso (mesmo ambiente do operador):
  `--org` obrigatório, `--job`/`--limit`/`--dry-run`, fail-closed sem
  `DATABASE_URL_WORKER`, sem vazamento de PII no resumo, reconciliação
  via CLI do migrador com saída 0/1.
- **B1-F7, M-T3, L1–L19** (`apps/worker/test/worker.int.test.ts`, 17
  testes novos): ciclo de vida do schedule (ver B1 acima). L18 (clock
  skew) documentado como limitação, não como PASS.
- **BM-1** (`packages/core/scripts/bench-file-purge-sweep.ts`): ver
  Benchmark BM-1 acima.
- D2-M2 atualizado para tolerar o crescimento do journal (precedente de
  T-M1-21): garante a entrada 0022 e a monotonicidade, sem pinar o total.

## Decisões B1/X1 (D-B1-1–D-B1-9)

- **D-B1-1: AUTORIZADA — implementação B1/X1 (2026-12-08)**, por
  autorização expressa do CTO. Merge e deploy continuam aguardando
  autorização.
- **D-B1-2: APROVADA COM CONDIÇÕES DE VALIDAÇÃO TÉCNICA (2026-12-08)**
  — alternativa C (tabela-registro + funções controladas + `CREATE OR
  REPLACE` em F1/G1). Alternativa B não aprovada; A reprovada (BL-1); D e
  E rejeitadas.
- **D-B1-3–D-B1-9: NÃO APROVADAS.** A implementação segue as
  recomendações explícitas da especificação onde ela declara uma opção
  recomendada, e registra cada escolha como "recomendação da especificação
  seguida, decisão D-B1-x ainda pendente": D-B1-3 (fila 600/1/60/backoff);
  D-B1-4 opção (i) (X1 usa F1 via conexão worker; nenhuma conexão do
  migrador no modo `--erasure-pending`); D-B1-5 (`attempts`/`last_error`
  só em exceção/timeout de F1); D-B1-6 (flags `--job`/`--limit`/
  `--dry-run`); D-B1-7 (M7 só por consulta manual); D-B1-8 (T5
  reespecificado: `refused_job_not_found` + anomalia, intenção segue
  `pending`); D-B1-9 (fail-closed: `stats.abandoned.at` não é marcador
  terminal). Manutenção sub-variante C1 (aplicação, nas mesmas transações
  de W1/G1/F1); C2 (trigger) não foi escolhida — C1 é a primária e C2
  segue a decidir. Onde não há recomendação, aplica-se
  fail-closed e registra-se como decisão aberta.

## Riscos e follow-ups (não bloqueantes)

- **Custo da pré-leitura em orgs gigantes**: medido até ~13 mil
  linhas/job; acima disso, o custo é linear e não medido. Otimização
  futura: limitar a varredura (ex.: paginar o passo 1 em TS).
- **Duplicação do construtor de metadados V4** (`erasure.ts` /
  `purge.ts`): se a forma mudar, atualizar os dois + os testes.
- **Evento `import.erasure_purged` com ator `user`**: se o evento de S1
  falhar (ex.: política de auditoria), o reconciliador completa depois
  — o expurgo nunca desfaz por falha de auditoria.
- **A-1/A-2/A-3 da auditoria M1**: follow-ups abertos da PR #24 (o
  branch `refused_wrong_organization` é defesa-em-profundidade
  inalcançável; `tenancy.int.test.ts` fora do inventário literal;
  T-M1-25 por catálogo).
- **Verificação de privilégios efetivos no banco vivo** segue pendente
  antes do deploy em staging (C1/C2 — ver relatório da PR).
- **M-2 (achado MÉDIO da auditoria da PR #25, pendência obrigatória
  antes da produção)**: BM-1 contribui mas não fecha M-2 — os perfis
  D4 completos de W1/S1 e os tetos de produção seguem sem validação
  definitiva.
- **G-22 (canal de alerta)**: única lacuna que impede declarar o
  monitoramento "pronto". G-08, G-12–G-18, G-21, G-23, G-24, PD-07/PD-09
  e V2 não são resolvidos por B1/X1.
- **Executor G-21/G-22 implementado (Etapa 2.7c-3, PR em andamento)**:
  migration 0024 (`ops.monitor_check_runs`, papel `retorna_monitor`) +
  `packages/core/scripts/monitor-check.ts` +
  `packages/core/src/imports/monitor.ts` (M1–M7, veredito, `alert_due`,
  heartbeat). G-21/G-22 seguem ABERTOS: só se consideram atendidos após
  o drill B-9 em staging.
- **D-B1-3–D-B1-9**: seguidas como recomendação da especificação e ainda
  pendentes de decisão do CTO (ver Decisões B1/X1 acima).
- **L18 (clock skew)**: não testável localmente sem alterar o relógio do
  servidor — limitação documentada, não PASS.
- **FK `file_purge_intents_job_fk`**: a 0021 a adiciona só `IF NOT
  EXISTS`, mas o ADD valida `file_purge_intents` sob FORCE RLS sem GUC e
  pode falhar num banco reconstruído por `db:reset` — verificar a
  presença da FK antes de rodar T5; o procedimento de restauração está
  documentado no teste (desligar FORCE+RLS nas duas pontas).
