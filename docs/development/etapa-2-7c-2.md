# Etapa 2.7c-2 — Anti-ressurreição na consolidação

Impede que uma importação posterior à exclusão de contato (D12, 2.7c-1)
recrie dados canônicos do titular: o gate anti-ressurreição roda dentro
da transação de consolidação, depois dos advisory locks compartilhados
com D12 e antes de qualquer escrita da linha. Contrato executado:
especificação consolidada da 2.7c-2 (diagnóstico → contrato → revisão de
consistência A1–A5 → consolidação, 2026-12-07).

## Gate — `isErasureSuppressed` (`packages/core/src/policy/suppression.ts`)

`isErasureSuppressed(tx, organizationId, keyring, identities)` retorna
`true` se e somente se existir, para QUALQUER identificador, uma entrada
vigente em `app.suppression_entries` com TODAS estas condições:

- `organization_id = organizationId` (filtro explícito);
- `value_kind` = `'email'` | `'phone'` | `'external_ref'` conforme o
  identificador;
- `effect = 'block'`, `channel = 'all'`, `purpose = 'all'`,
  `reason = 'erasure'`;
- `value_hmac` igual ao HMAC do identificador em QUALQUER versão do
  keyring;
- sem sucessor (`NOT EXISTS ... supersedes_id = e.id`).

HMACs: e-mail/telefone via `suppressionHmacsAllVersions`;
`external_ref` via `suppressionHmacsExternalRefAllVersions` — o
`data_source_id` participa do domínio do HMAC, então o mesmo id externo
em outra origem produz HMAC diferente e NÃO é bloqueado. As entradas são
os valores JÁ normalizados de `candidate.identity` (linhas de contato)
ou de `activity.contactRef` (linhas de atividade); nunca re-normalizar
valores crus (a normalização de supressão recusa telefone sem DDI
explícito, enquanto a ingestão o aceita com suposição registrada).

Fail-closed: `requireKeyring(keyring)` no início (sem keyring ou keyring
vazio → `SuppressionError('keys_unavailable')`); qualquer erro de banco
propaga e aborta a transação inteira. Guard de contexto: antes das
consultas, `SELECT app.current_organization_id()` deve ser igual a
`organizationId`, senão `SuppressionError('invalid_state')` — sem ele,
uma leitura RLS sob contexto errado retornaria zero linhas (fail-open
silencioso).

Não reutilizar (proibido): `coveringBlock` (ignora `reason`),
`resolveActiveSuppressions` (abre transação própria),
`findActiveSuppressions` (não suporta `external_ref`), decisões de
elegibilidade (2.7b). O gate é somente leitura em `suppression_entries`.

## Call sites

- `consolidateContactRow`: gate na PRIMEIRA linha, antes de
  `resolveContact` e de `resolveCompany`, e de qualquer escrita.
  Identidades: `emails` e `phones` de `candidate.identity`,
  `externalRefs = [{ dataSourceId: job.data_source_id, externalId }]` se
  `candidate.identity.externalId` presente.
- `consolidateActivityRow`: gate na PRIMEIRA linha, antes de
  `resolveContact` e de qualquer escrita em `timeline_events`.
  Identidades: as de `activity.contactRef` (mesma origem
  `job.data_source_id` para o externalId).

Qualquer identificador da linha suprimido por D12 → a linha inteira é
bloqueada. Nenhuma persistência parcial: nem empresa, nem contato, nem
canal, nem referência externa, nem observação, nem negócio, nem
permissão, nem atividade.

## Por que o gate posterior aos locks observa as supressões confirmadas

A consolidação roda em `READ COMMITTED` e adquire os locks consultivos
compartilhados com D12 ANTES de processar qualquer linha, na mesma ordem
lexicográfica e no mesmo formato de chave (`pg_advisory_xact_lock(hashtext('import:' || key))`,
chaves `email:<v>`, `phone:<v>`, `ext:<ds>:<id>` — código existente em
`consolidate.ts`, sem alteração). D12 cria as supressões DENTRO da
transação que detém os locks da identidade; a consolidação só adquire os
locks quando D12 liberou (commit) — ou fica aguardando, e o gate ainda
não rodou. O lock é o ponto de linearização; a releitura pós-lock é o
que torna a verificação válida. Um SELECT de supressão antes da
transação (ou antes dos locks) é explicitamente insuficiente (snapshot
desatualizado + TOCTOU).

Ressalva de ordenação (collation): a consolidação ordena as chaves em
JavaScript (`[...lockKeys].sort()`, UTF-16); D12 ordena em SQL
(`array_agg(k ORDER BY k)`, collation do banco). As ordenações coincidem
sob collation C para as chaves relevantes; sob outras collations, pode
haver divergência teórica para chaves que diferem primeiro em pontuação
ou caixa — deadlock possível, sem impacto na correção do gate (a
correção depende de cada operação adquirir seu conjunto completo antes
de trabalhar). A consolidação trata `40P01` como
`concurrent_modification` → retry. O wrapper de D12 NÃO mapeia `40P01`
(limitação preexistente da 2.7c-1, sem alteração).

## Keyring do worker

- `packages/config/src/env.ts`: em `workerEnvSchema`,
  `SUPPRESSION_HMAC_KEYS` e `SUPPRESSION_HMAC_CURRENT_VERSION` são
  OBRIGATÓRIAS. `loadEnv(workerEnvSchema)` falha rápido na inicialização
  com `EnvValidationError` (só nomes e motivos, nunca valores).
- `apps/worker/src/main.ts`: `parseSuppressionKeyring(...)` na
  inicialização; o keyring é passado a
  `createWorker({ ..., suppressionKeyring: keyring })`.
- `WorkerOptions.suppressionKeyring: SuppressionKeyring` — obrigatório.
- `importHandler(db, { keyring })` →
  `processImport(db, payload, { keyring, isLastAttempt })`.
- `ProcessImportOptions.keyring: SuppressionKeyring | null` (nulável no
  tipo para permitir testes que afirmam o fail-closed; em produção
  sempre não-nulo).
- `requireKeyring` é executado (a) no início de `processImport`, ANTES
  de `stageImport`; (b) novamente dentro de `isErasureSuppressed`, a
  cada invocação.
- Sem as vars, TODOS os imports falham fechado — mitigado pelo fail-fast
  na inicialização (erro no deploy, não no job). Falha de start do
  worker → saída com código não-zero; a supervisão deve alertar. O
  worker nunca roda sem keyring válido.
- Paridade web/worker: os dois processos devem carregar o MESMO mapa de
  versões. Divergência (worker sem uma versão que a web usa) = blocks
  invisíveis ao gate = fail-open.

### Rotação de keyring

Três conjuntos distintos:

- **R(P)** — reconhecimento: versões no mapa do keyring do processo P.
  Usado para LEITURAS (gate, `ensureErasureSuppressions`,
  `findActiveSuppressions`, elegibilidade).
- **C** — criação: `currentVersion`. Usado para ESCRITAS: novos blocks
  nascem com `key_version = C`. Só a web cria. O worker nunca cria.
- **P** — proteção: `{ key_version : existe block vigente sob essa
  versão }`. Vigente = sem sucessor.

Invariantes: **I1:** `R(worker) ⊇ P`. **I2:** `R(web) ⊇ P`.
**I3:** `C ∈ R(web)` (garantido por `parseSuppressionKeyring`).

**Adição de versão (ex.: v2; estado atual v1):** 1. adicionar a nova
versão ao mapa do WORKER (`R(worker) = {v1, v2}`); 2. implantar e
verificar TODAS as instâncias do worker; 3. adicionar a nova versão ao
mapa da WEB e torná-la corrente (`R(web) = {v1, v2}`, `C = v2`);
4. implantar e verificar TODAS as instâncias da web. **Nunca
web-primeiro:** se a web movesse primeiro com `R(worker) = {v1}`, o
primeiro block v2 criado por D12 seria invisível ao gate → janela de
fail-open até o deploy do worker.

**Remoção de versão (ex.: remover v1):** 1. confirmar que TODAS as
instâncias da web já usam a nova versão corrente; 2. confirmar que
nenhum escritor antigo ainda pode criar blocks com a versão anterior;
3. consultar o banco e provar que não existem blocks vigentes
dependentes da versão antiga (TODOS os motivos, não apenas `erasure` —
remover v1 com um `opt_out` vigente cegaria também a elegibilidade); se
houver dependência, a remoção é PROIBIDA; 4. remover primeiro da WEB e
concluir o rollout; 5. remover depois do WORKER e concluir o rollout.
A prova do passo 3 só é válida depois dos passos 1–2 (uma instância
antiga da web com `C = v1` poderia criar um block v1 DEPOIS da
consulta). Assimetria: remover da web primeiro causa no máximo
DUPLICAÇÃO segura (D12 não encontra o block v1 e cria um v2); remover
do worker primeiro torna o gate incapaz de reconhecer a supressão →
fail-open. Rollback de deploy segue as mesmas regras da remoção.
Rotação NÃO exige re-keying de blocks existentes (mantêm
`key_version`; leituras consultam todas as versões).

## Novo status terminal: `erasure_suppressed`

- Máquina de estados: `pending → erasure_suppressed` (terminal).
  Alcançável somente durante a consolidação, a partir de `pending`. Sem
  transições de saída; um job completado nunca re-consolida
  (`runIdempotent` retorna `duplicate`), então o status é estável.
- Quando o gate bloquear, na mesma transação e no lugar da consolidação
  normal:

```sql
UPDATE app.import_rows
   SET status = 'erasure_suppressed',
       contact_id = NULL, company_id = NULL, deal_id = NULL,
       errors = '[{"level":"row","code":"erasure_suppressed"}]'::jsonb,
       raw = '{}'::jsonb,
       normalized = NULL
 WHERE id = ${rowId}
```

(`raw` é `NOT NULL` → `'{}'`; `normalized` é anulável → `NULL`.
`errors` contém SOMENTE o código de supressão — questões de campo do
staging não sobrevivem, a linha não carrega mais conteúdo pessoal.)

- **Stats:** `ImportJobStats` ganha `erasureSuppressed: number`;
  `statsFromCounts` mapeia `counts['erasure_suppressed'] ?? 0`. O
  `completed` estrito é preservado: linhas bloqueadas são terminais,
  `pending = 0`.
- **Auditoria:** somente a contagem agregada no evento
  `import.completed` (`metadata.erasure_suppressed`). Não há evento de
  auditoria individual por linha (o registro é a própria linha).
- **Diagnóstico (2.6b):** a linha aparece com status + código, sem
  conteúdo — comportamento esperado.
- **Migration 0020** (`packages/db/migrations/0020_etapa2_import_row_erasure_suppressed.sql`):
  `DROP CONSTRAINT import_rows_status` + `ADD CONSTRAINT` com os 7
  estados; `IMPORT_ROW_STATUSES` em `packages/db/src/schema.ts` ganha
  `'erasure_suppressed'`. Snapshot copiado de 0019 + `_journal.json`.
  Nota: `pnpm db:migrate` sozinho pode pular a 0020 num banco cujo
  `drizzle.__drizzle_migrations` já tenha `created_at` maior que o
  `when` sequencial do journal (mesmo padrão de 0017–0019); `pnpm
  db:reset` aplica todas as migrations em ordem, e o CI roda migrate →
  migrate → reset → testes, então o CI está coberto pelo passo de reset.

## Fronteira de staging (declaração explícita)

- `stageImport` ocorre ANTES da transação que adquire os locks
  (transação própria, anterior à consolidação). Consequentemente: o
  gate protege a consolidação canônica; a limpeza de `raw` e
  `normalized` acontece quando a linha é bloqueada durante a
  consolidação; dados pessoais de staging podem existir antes disso;
  jobs abandonados e bytes de arquivos dependem da 2.7c-3 e PD-13.
- A 2.7c-2 impede a ressurreição **na consolidação canônica** (contatos,
  canais, refs, observações, eventos, negócios, permissões).
- Ela NÃO garante eliminação imediata de dados pessoais gravados em
  staging por importações posteriores à exclusão: um job staged depois
  de D12 carrega `normalized`/`raw` do titular em `import_rows` até a
  conclusão do job (linhas bloqueadas têm o conteúdo limpo na
  consolidação) e até o purge (jobs que nunca consolidam).
- Essa lacuna é tratada pela 2.7c-3 (expurgo de bytes) e pela política
  de retenção PD-13. NÃO afirmar que D12 elimina bytes de jobs futuros
  ou abandonados.

## Fluxo transacional (alterações da 2.7c-2)

Ordem exata dentro de `processImport`:

1. `requireKeyring(opts.keyring)` — antes de qualquer outra operação.
   Falha → exceção propaga (retry da fila; última tentativa → `failed`,
   `failure_stage='consolidation'` via `markImportFailed`).
2. `stageImport` (transação própria). Sem mudança. [FRONTEIRA: o
   staging ocorre ANTES da transação que adquire os locks; o gate não
   cobre staging.]
3. `runIdempotent` abre a transação de consolidação: chave de
   idempotência → `queued → processing` → atestados → linhas `pending`
   → advisory locks em lote (ordenados) → por linha, em ordem de
   `row_number`: gate
   (`isErasureSuppressed`) na primeira linha de
   `consolidateContactRow`/`consolidateActivityRow`; `true` → UPDATE
   para `erasure_suppressed` com limpeza, nenhuma outra escrita para a
   linha; `false` → consolidação normal; erro no gate → exceção
   propaga, transação inteira aborta (rollback total, sem estados
   finais, sem `stats`, sem auditoria de conclusão) → `countRowsByStatus`
   → `stats` (inclui `erasureSuppressed`) → `pending !== 0` →
   `StaleJobStateError` → job `completed` + `stats` → audit
   `import.completed` (metadata inclui `erasure_suppressed`).
4. Erros: `StaleJobStateError` / `23505` / `40P01` / `40001` →
   `ImportError('concurrent_modification')` → retry. `SuppressionError`
   e qualquer erro de banco no gate → retry; última tentativa →
   `failed` (`failure_stage='consolidation'`). Nenhum caminho captura
   erro do gate e continua.

O gate é chamado dentro de `consolidateContactRow`/
`consolidateActivityRow` (primeira linha), não no loop de
`processImport` — assim qualquer futuro chamador dessas funções herda
a proteção, e o loop permanece apenas orquestração.

Falha pós-locks nos testes (cenários 10/11): proxy de banco
(`failFirstQueryAfterAdvisoryLocks`, `packages/core/test/db-proxy.ts`)
arma na aquisição dos advisory locks e falha a primeira consulta
subsequente que não seja aquisição de lock — reproduz rollback
transacional real, sem hook no core e sem depender de privilégios
administrativos (SLOP-04d-3 removeu o hook test-only que existia em
`ProcessImportOptions`). Para manter a transação aberta sem abortar
(cenário A), a barreira do proxy de banco
(`pauseFirstQueryAfterAdvisoryLocks`, SLOP-04d-4) pausa a primeira
consulta após os locks até o teste liberar — também sem hook no
core e sem sleep.

## Testes

`packages/core/test/import-consolidation.int.test.ts`, bloco
`anti-ressurreição (Etapa 2.7c-2)`.

Setup: contato semeado por importação; D12 via `eraseContact` com
chave de assinatura de teste (`test-k1-res`, status `'previous'` —
o índice de `'current'` único pertence ao `'test-k1'` de
`erasure.int.test.ts`; a chave é registrada antes de CADA exclusão,
porque o `beforeAll` daquele arquivo apaga todas as chaves). Mesmo
keyring de teste (v1+v2, corrente v2) para importação e exclusão, para
os HMACs coincidirem. Contato semeado: Ana (`c1`, `ana@exemplo.test`,
`11999990001` → E.164 `+5511999990001`, empresa + negócio `d1`).

Detalhe de D12 relevante para as asserções: após a exclusão,
contatos/canais/observações/eventos/permissões = 0, mas empresas = 1,
negócios = 1 (desvinculados, anonimizados) e `external_refs` = 1 (a ref
do negócio sobrevive) — por desenho (D-2/J-1). As asserções comparam
contagens por snapshot (antes vs depois da reimportação), não zero
absoluto para esses três.

### Funcionais (14 cenários do §8.1; o 13 é dividido em 13 e 13b)

| # | Cenário | Asserção principal |
|---|---|---|
| 1 | Reimportado com o mesmo telefone | Linha `erasure_suppressed`; ids NULL; `raw='{}'`, `normalized` NULL; `errors=[{level:'row',code:'erasure_suppressed'}]`; `stats.erasureSuppressed=1`, `committed=0`; nenhum dado canônico novo; audit `import.completed` com `erasure_suppressed: 1` e nenhum evento por linha |
| 2 | Mesmo e-mail, telefone diferente | Linha bloqueada |
| 3 | Mesmo telefone, e-mail diferente | Linha bloqueada |
| 4 | `external_ref` da mesma origem | Linha bloqueada (mesmo `data_source_id` da seed) |
| 5 | Mesmo `external_ref` em outra origem | Linha `committed`; novo contato criado |
| 6 | Um identificador suprimido + outro não | Linha inteira bloqueada; nada do identificador não-suprimido persiste |
| 7 | Block `opt_out` sem block `erasure` | Linha `committed` |
| 8 | Block `legal` sem block `erasure` | Linha `committed` |
| 9 | Block `erasure` liberado | Linha `committed` (só vigente conta) |
| 10 | Retry após abort (falha pós-locks via proxy de banco) | Rollback real (job `queued`, linha `pending`, sem chave de idempotência) → reentrega bloqueia a linha |
| 11 | Job criado antes da exclusão, consolidado depois | Linhas staged apagadas por D12; consolidação não recria nada; variante com job staged DEPOIS de D12 → gate bloqueia |
| 12 | Linha de atividade com `contactRef` suprimido | Linha `erasure_suppressed`; nenhum `timeline_events` (mesmo que outro identificador do `contactRef` resolva um contato vivo) |
| 13 | Sem keyring | `processImport` lança `keys_unavailable` antes de qualquer persistência; última tentativa → `failed` (`failure_stage='consolidation'`) |
| 13b | Erro de banco no gate | `REVOKE SELECT` em `suppression_entries` → rollback total (job `queued`, linha `pending`); grant restaurado → retry com sucesso |
| 14 | Reprocessamento idempotente | Job completado reapresentado como `queued` → `duplicate`, nada recriado |

### Concorrentes (determinísticos — `pg_locks`, sem `sleep` arbitrário)

- **A — consolidação primeiro:** consolidação em background pausada
  pela barreira do proxy de banco
  (`pauseFirstQueryAfterAdvisoryLocks`, SLOP-04d-4) na primeira
  consulta após os advisory locks; comprovação em `pg_locks` da
  identidade completa dos 2 locks da identidade (classid/objid/
  objsubid, `granted=true`) e da transação aberta
  (`idle in transaction`); D12 iniciado sem aguardar e bloqueado
  pelo PID exato da consolidação (`pg_blocking_pids`);
  `eraseContact` → `erasure_busy` (~5 s `lock_timeout`); liberada a
  barreira, a consolidação conclui (`committed=1`); nova tentativa
  de D12 → `erased`; estado final: contato excluído, audit
  `contact.erased` presente.
- **B1 — D12 primeiro:** `eraseContact` → `erased`; consolidação
  bloqueia a linha (`erasureSuppressed=1`, `committed=0`); nenhum
  dado canônico recriado.
- **B2 — D12 primeiro, com contenção real de locks:** sessão S1
  independente segura os MESMOS locks consultivos (mesmas chaves e
  ordem que D12); consolidação em background; polling de `pg_locks`
  até a consolidação aparecer com `granted=false` (prova que bloqueou
  nos locks, sem executar o gate antes da liberação); S1 faz
  `ROLLBACK`; consolidação adquire os locks e o gate bloqueia a linha.

Sincronização por observação de estado no banco (polling de `pg_locks`
com timeout APENAS como limite de falha do teste, nunca como
temporização). Conexões independentes para consolidação em background
(`workerDb2`, `application_name='test-27c2-cons-bg'`).

## Arquivos alterados

| Arquivo | Mudança |
|---|---|
| `packages/core/src/policy/suppression.ts` | Nova `isErasureSuppressed` |
| `packages/core/src/policy/index.ts` | Exporta `isErasureSuppressed` e `requireKeyring` |
| `packages/core/src/imports/consolidate.ts` | `ProcessImportOptions.keyring`; `requireKeyring` antes de `stageImport`; gate na 1ª linha das duas funções de linha; status `erasure_suppressed` em `RowOutcome`; `stats.erasureSuppressed`; metadado no audit `import.completed`; limpeza `raw`/`normalized` (o hook test-only pós-locks desta etapa foi removido no SLOP-04d-3, substituído pelo proxy de banco) |
| `packages/core/src/imports/diagnostics.ts` | Reconstrução de stats inclui `erasureSuppressed` |
| `packages/db/src/schema.ts` | `IMPORT_ROW_STATUSES` += `'erasure_suppressed'` |
| `packages/db/migrations/0020_etapa2_import_row_erasure_suppressed.sql` (+ snapshot + `_journal.json`) | CHECK `import_rows_status` com os 7 estados |
| `packages/config/src/env.ts` | `workerEnvSchema`: vars HMAC obrigatórias |
| `packages/config/src/index.ts` | Re-exporta `parseSuppressionKeyring`, `SuppressionKeysError`, `SuppressionKeyring` |
| `apps/worker/src/main.ts` | Parse do keyring na inicialização (fail-fast) |
| `apps/worker/src/worker.ts` | `WorkerOptions.suppressionKeyring` (obrigatório) |
| `apps/worker/src/jobs/import.ts` | `importHandler` recebe `keyring` obrigatório → `processImport` |
| `apps/worker/test/helpers.ts`, `apps/worker/test/import-worker.int.test.ts`, `apps/worker/test/worker.int.test.ts`, `apps/worker/test/fixtures/run-worker.ts` | Keyring de teste no worker |
| `packages/core/test/env.test.ts` | Vars HMAC no teste de config válida + teste de ausência → `EnvValidationError` |
| `packages/core/test/import-consolidation.int.test.ts` | Bloco 2.7c-2 (14 funcionais + A/B1/B2) + keyring nos call sites existentes |
| `packages/core/test/import-diagnostics.int.test.ts`, `packages/core/test/import-permissions.int.test.ts`, `packages/core/test/import-purge.int.test.ts`, `packages/core/test/records-contacts.int.test.ts` | Keyring nos call sites de `processImport` |

**Não alterados:** `erasure.ts`, migration 0019, `eligibility.ts`,
`suppression-hmac.ts` (sem novo mecanismo criptográfico), workflows,
grants/policies, `ERASURE_LIMITS`, timeouts.

## Riscos residuais e dependências

- **R1 — identificadores novos, nunca vinculados ao contato excluído,
  não são bloqueáveis** pelo modelo de identidade atual. Fronteira do
  modelo (a mesma de D12).
- **R2 — dados de consolidação confirmados antes da exclusão podem
  existir até a execução bem-sucedida de D12.** Mitigação parcial:
  `erasure_busy` + retentativa. Fechar de vez exigiria gate de envio
  (fora do escopo).
- **R3 — keyring no worker.** Sem as vars, TODOS os imports falham
  fechado. Mitigado pelo fail-fast na inicialização e pela paridade
  web/worker.
- **R4 — resíduos de staging e jobs abandonados dependem da 2.7c-3 e
  PD-13.** A 2.7c-2 limpa o conteúdo das linhas bloqueadas na
  consolidação; não apaga bytes de arquivos nem staging de jobs que
  nunca consolidam.
- **R5 — dados de empresa e tratamento de documentos permanecem
  condicionados a J-1.** D12 não apaga empresas; uma linha NÃO
  bloqueada que referencia a empresa do titular pode atualizar dados
  da empresa.
- **R6 — RLS fail-open teórico** se o contexto de organização estiver
  errado. Mitigado pelo guard de `current_organization_id` no gate +
  mesma transação já ter carregado job/linhas sob o mesmo contexto.
- **R7 — performance.** Gate = 1 consulta por linha (HMACs em `IN`,
  índice `suppression_entries_lookup_idx` existente). Custo linear
  pequeno.

**Dependências:** nenhuma externa. Depende apenas de D12 mergeado
(2.7c-1) e das vars de env do worker no deploy.

## Correção do journal de migrations (F1, auditoria 2.7c-2, M1)

- **Defeito:** o journal (`packages/db/migrations/meta/_journal.json`)
  tinha `when` não-monotônico — 0017–0020 com valores sintéticos
  (1770000000017–20), menores que o `when` real de 0016
  (1796649809764). O migrador do `drizzle-orm@0.45.4` só aplica
  entradas com `when` maior que o `max(created_at)` registrado e
  nunca compara hashes: em banco existente com 0016, `db:migrate`
  retornava sucesso mas ignorava 0017–0020 silenciosamente.
- **Correção (nesta etapa, sem alterar D12):** `when` de 0017–0020
  ajustado para valores reais estritamente crescentes
  (1796687364141–1796687364144, na ordem do journal), todos maiores
  que 1796649809764; e as instruções não-idempotentes de
  `0019_etapa2_erasure_single_entry.sql` tornadas re-executáveis
  (`CREATE TABLE`/`CREATE UNIQUE INDEX` com `IF NOT EXISTS`,
  `DROP POLICY IF EXISTS` antes do `CREATE POLICY`,
  5× `DROP POLICY IF EXISTS`), para que a re-execução pós-correção
  não falhe em bancos já resetados. Nenhuma outra entrada do journal
  foi tocada; `prevId`/`id` inalterados.
- **Prova:** banco existente (só 0000–0016) recebe 0017–0020 via
  `db:migrate`; banco resetado re-executa 0017–0020 sem erro no
  1º `migrate` e é no-op no 2º; `db:reset` aplica as 21 migrations.
