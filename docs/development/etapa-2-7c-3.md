# Etapa 2.7c-3 — Expurgo de arquivos-fonte (W1/S1/G1/A1)

Implementa o expurgo dos bytes de importação após a exclusão de contato
(D12), fechando a promessa do contrato D12 §5 (B3) em semântica: a exclusão
torna durável o registro dos jobs que ainda guardam bytes/staging do
titular (intenções `pending` em `app.file_purge_intents`), tenta o expurgo
síncrono dos jobs terminais (S1) e deixa o restante para o reconciliador
(A1). A decisão D-2 (CTO, 2026-12-08) autoriza a função controlada
`app.record_gate_purge_intent(p_job_id)` como única via do worker para
registrar intenções `gate` — **sem** `INSERT` direto em
`file_purge_intents` para `retorna_worker`.

Fora do escopo: B1/X1 (sweeper assíncrono), T0, L1–L19, abandono, D-4,
snapshot (V2), `failed`-web/`canceled`, 2.7c-4/2.7c-5, produção, canal de
alerta, runbook.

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

Após o COMMIT de D12 (hook de teste `afterErasureCommit` entre as fases,
para simular a queda): lê as intenções `pending` desta exclusão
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
  e S1 (hook `afterErasureCommit`) ⇒ intenções `pending` e S1 posterior
  completa; espelho das colunas de identidade com o catálogo.
- **F5** (`packages/core/test/import-purge.int.test.ts`, 8 testes
  novos): G1 registra a intenção `gate`; sem supressão, nenhuma
  intenção; re-consolidação não duplica (D2-06 2ª metade); mensagem
  (jobA, orgB) ⇒ `job_not_found`, sem intenção e sem vazamento (D2-02
  2ª metade); reconciliador registra `import.erasure_purged` uma única
  vez; evento já registrado por S1 não é duplicado; M7
  (com/sem intenção); idade da intenção `pending` mais antiga.
- Baselines preservadas: unitários 347/347, integração 508/508 antes da
  PR (novos testes somam-se a elas; regressão integral no relatório da PR).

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
