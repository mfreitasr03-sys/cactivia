# Etapa 2.7c-1 — Núcleo de exclusão de contato (D12)

Implementa o núcleo transacional `eraseContact` do contrato D12 consolidado
(rodada 2.7c-0: B1, B2, B3, D4). Sem rota/tela (2.7c-4), sem anti-ressurreição
na consolidação (2.7c-2) e sem executor de expurgo de arquivos (2.7c-3) —
o desfecho reporta `filePurge: 'pending' | 'not_applicable'` quando há
partes de arquivo dos jobs alcançados.

## Migrations

- **0014** — `suppression_entries` aceita `value_kind='external_ref'`
  (CHECK de valores + CHECK de compatibilidade tipo×canal reescrito sem
  enfraquecer os tipos existentes: `external_ref` exige `channel='all'`).
- **0015** — DELETE/UPDATE estritamente controlados para a exclusão web:
  as políticas genéricas (só organização) de `contacts_delete`,
  `import_rows_delete`, `deals_delete`, `deals_update` e `companies_update`
  são substituídas por políticas **por papel**: web (`retorna_app`) exige
  membership ativa owner/admin na organização da linha; worker mantém a
  política organizacional original; migrador mantém a sua (o expurgo da
  Etapa 2.5 exclui staging como migrador). Grants: `DELETE` em
  `contacts`, `import_rows`, `deals` e `UPDATE` de colunas específicas em
  `deals` (desvínculo) e `companies` (nome — anonimização MEI) apenas para
  `retorna_app`. Nenhum privilégio novo em `audit_log`/`suppression_entries`.
- **0019** — fronteira única D12 (arquitetura A2): tabela
  `ops.erasure_signing_keys`, função `app.erase_contact(...)` como único
  ponto de entrada, revogação das funções auxiliares e do DML direto
  exclusivo de D12 para `retorna_app` — detalhada na seção própria abaixo.

## Serviço — `packages/core/src/policy/erasure.ts`

`eraseContact(db, ctx, keyring, { contactId, reasonCode, requestRef? })`,
somente owner/admin (verificado na transação), organização do contexto
`withMember`. Desfechos tipados: `erased`, `contact_not_found` (idêntico
para inexistente e outra organização), `erasure_busy`, `erasure_unstable`,
`erasure_requires_async`.

Sequência por tentativa (máx. 2 transações independentes, protocolo B2):
pré-leitura fora da transação → `SET LOCAL lock_timeout/statement_timeout`
→ advisory locks nas chaves de identidade (`email:`, `phone:`,
`ext:<origem>:<id>`, ordem lexicográfica, mesmo `hashtext('import:'||chave)`
da consolidação) → releitura → conjuntos divergentes = rollback integral e
nova tentativa; nenhum lock após a releitura; `55P03` → `erasure_busy` sem
retry → contagem prévia e teto → supressões `erasure` garantidas
(`ensureErasureSuppressions`: e-mail, telefone compartilhado, e cada
referência externa com HMAC de domínio próprio
`suppression|<org>|external_ref|<data_source_id>|<bytes>:<external_id>`,
idempotente) → negócios → staging → exclusão do contato (cascatas) →
auditoria `contact.erased` estruturada (sem texto livre, sem PII).

Negócios (D-2, contrato final): com empresa, desvínculo + sanitização
(`title`/`loss_reason_raw` nulos, `raw={}`), campos comerciais preservados.
**Sem empresa, o negócio é preservado como histórico anonimizado**: mesmo
desvínculo e sanitização, `company_id` permanece nulo e o registro recebe a
marca técnica `anonymized_by_erasure` (booleano, sem PII). Integridade
(migration 0016): o CHECK `deals_owner` passa a
`(contact_id is not null or company_id is not null or anonymized_by_erasure)
and (not anonymized_by_erasure or contact_id is null)` — negócio comum
continua exigindo contato ou empresa; sem ambos, só com a marca; e a marca
implica contato já removido. A marca só é gravável pela web sob a política
`deals_update_web` (owner/admin, migration 0015) com grant de coluna
específico (0016); a web não tem INSERT em `deals`, e nenhum outro fluxo a
define. Contagem `dealsAnonymized` no limite D4, sem dupla contagem.
**Proteção da marca (migration 0017, validação final)**: o diagnóstico em
PostgreSQL real mostrou que owner/admin (papel web) e worker conseguiam
marcar diretamente, sem sanitização e sem auditoria. Correção: a web perde
o grant de UPDATE da coluna e o worker perde o UPDATE amplo de `deals`
(recebe só as colunas da consolidação); a transição passa a ser
exclusivamente a função `app.mark_deal_anonymized_by_erasure(uuid)`
(SECURITY DEFINER, search_path fixo, EXECUTE só para `retorna_app`), que
valida membership ativa owner/admin na organização do negócio (âncora
`app.current_user_id()`, a mesma de todas as políticas RLS), exige negócio
sem empresa ainda vinculado e exige o evento `contact.erased` do contato
já gravado **na mesma transação** pelo mesmo ator — sem auditoria, sem
marca. A sanitização é executada pela própria função. Por isso o
`eraseContact` grava a auditoria antes do passo de negócios; qualquer
falha posterior reverte tudo junto.
**Integridade da auditoria (migration 0018, prova final)**: o teste de
falsificação demonstrou que, com a política de 0005, um owner/admin via
`retorna_app` inseria um `contact.erased` forjado e a função de marcação o
aceitava (marca sem exclusão). Correção: a política de INSERT de
`audit_log` exclui `action='contact.erased'` das branches de
`retorna_app`/`retorna_worker`; o evento passa a ser gravado exclusivamente
pela função restrita `app.record_contact_erasure_audit(...)` (SECURITY
DEFINER), que valida membership owner/admin e a organização do contato; a
branch do dono da função (migrador) é estreita — só esse evento, só com o
ator do contexto. O teste de falsificação agora prova: INSERT direto
rejeitado, marca não produzida, contato intacto.
Consumidores inspecionados: consolidação (cria negócios sempre com
contato/empresa), detalhe de contato (consulta por `contact_id` — o
histórico anonimizado simplesmente não aparece sob contato algum) e a tela
de contato; nenhum assume `company_id` preenchido.
**Companies nunca é alterado por este fluxo** (correção da revisão CTO):
identificar MEI por coincidência de nome não é evidência suficiente; o
destino de `companies.name`/`document` no caso MEI é a pendência **J-1**,
sem heurística implementada.

Staging: apaga linhas vinculadas (`contact_id`) e órfãs cuja identidade
normalizada (contato ou `activity.contactRef`) corresponda a qualquer
identificador do titular — e-mail, telefone ou `external_id` **na mesma
origem** (o job da linha precisa ser daquela `data_source`).

## Limites D4 — benchmark

`packages/core/scripts/bench-erasure.ts` (`pnpm --filter @retorna/core
bench:erasure`), PostgreSQL 16 local, operação real ponta a ponta:

| Perfil | Registros afetados | Tempo |
| --- | --- | --- |
| Típico (3 canais, 20 eventos, 30 observações, 40 staging) | ~55 | 23 ms |
| Pesado (5 canais, 2.000 eventos, 2.000 observações, 20 negócios, 5.000 staging) | 9.029 | 2.705 ms |

Limites fixados com margem ≥ 2× sobre o perfil pesado (extrapolação linear
do teto de registros ≈ 6 s, bem abaixo do prazo total):

- `lockTimeoutMs = 5.000` — espera máxima por advisory locks por transação.
- `statementTimeoutMs = 15.000` — por instrução SQL (`SET LOCAL`).
- `totalDeadlineMs = 25.000` — prazo total controlado pelo serviço
  (relógio monotônico entre fases e tentativas).
- `maxAffectedRows = 20.000` — soma de canais, permissões, eventos,
  observações, referências, negócios e linhas de staging; acima disso,
  rollback integral e `erasure_requires_async` (nenhuma supressão parcial).

## Fronteira única D12 — arquitetura A2 (migration 0019)

As migrations 0017/0018 tornaram a marca e a auditoria transições
restritas, mas as duas funções auxiliares continuavam executáveis por
`retorna_app` e podiam ser combinadas fora do fluxo integral. A migration
0019 fecha essa fronteira com um único ponto de entrada:

- **`app.erase_contact(...)`** (SECURITY DEFINER, `search_path` fixo) é a
  única operação D12 executável por `retorna_app`. Executa atomicamente:
  identidade/membership, snapshot e locks ordenados (B2), releitura e
  comparação, verificação de assinatura, completude das supressões,
  pré-contagem D4, auditoria, sanitização/desvínculo de negócios, exclusão
  de staging e do contato, e retorno tipado.
- **Assinatura Ed25519 (A2)**: o servidor assina um canônico com prefixo
  de comprimento (domínio `retorna/erasure/v1`) que vincula organização,
  contato, ator, motivo, `requestRef`, chave de assinatura, versão HMAC e
  todas as tuplas ordenadas `(tipo, origem, valor, HMAC atual, HMACs de
  todas as versões)`. A chave privada existe **somente** no servidor
  (`ERASURE_SIGNING_KEY_ID`/`ERASURE_SIGNING_PRIVATE_KEY`); o PostgreSQL
  guarda apenas chaves públicas em `ops.erasure_signing_keys` (sem
  nenhum grant para `retorna_app`/`retorna_worker`) e verifica com
  `pgsodium.crypto_sign_verify_detached` (pgsodium 3.1.8). A custódia da
  chave HMAC de supressão não muda.
- **Rotação**: no máximo uma chave `current`; a anterior (`previous`)
  continua verificando durante a janela de rotação; `retired` falha
  fechado (`signing_key_unavailable`). Provisionamento:
  `packages/db/scripts/generate-erasure-key.ts` (gera o par; a privada vai
  para o cofre/env do servidor) e `provision-erasure-key.ts` (publica a
  pública via canal do migrador).
- **Revogações**: EXECUTE das funções auxiliares
  (`record_contact_erasure_audit`, `mark_deal_anonymized_by_erasure`) e o
  DML direto exclusivo de D12 (DELETE em contacts/import_rows/deals,
  UPDATE das colunas de deals/companies da 0015) foram revogados de
  `retorna_app`, com as políticas web correspondentes removidas. Grants
  do worker e do migrador preservados.
- **B2/watchdog no wrapper** (`eraseContact`): cada tentativa é uma
  invocação independente de `withMember` chamando a função uma única vez;
  no máximo 2 tentativas; `lock_timeout`/`statement_timeout` derivados do
  orçamento restante (relógio monotônico, prazo total de 25 s). Um
  watchdog com cliente de controle **reservado antes** da transação chama
  `pg_cancel_backend(pid)` ao esgotar o orçamento; esgotamento e `57014`
  são erros operacionais (`ErasureTimeoutError`), nunca desfechos
  tipados; sem segunda tentativa após o esgotamento.
- **pgsodium no bootstrap**: a extensão não é confiável e o migrador é
  NOSUPERUSER, portanto `CREATE EXTENSION pgsodium` roda no
  `db:bootstrap` (canal administrativo), e a migration 0019 apenas
  verifica a presença e falha com instrução clara se ausente.
- **CI**: o job de integração usa a imagem pinada
  `supabase/postgres:17.6.1.178` (mesma família do ambiente Supabase de
  produção, com pgsodium 3.1.8), substituindo o `postgres:17` vanilla.

## Pendências herdadas

- J-1 (jurídico/produto, NÃO resolvida): identificação de MEI/empresa
  individual e destino de `companies.name`/`document` nesses casos.
- (Resolvido) Exceção D-2: negócios sem empresa preservados como histórico
  anonimizado marcado — ver acima.
- J-2/PD-13: retenção dos HMACs `erasure` e do evento de auditoria.
- Expurgo de bytes dos arquivos: PR 2.7c-3 (o desfecho já sinaliza
  `filePurge: 'pending'`).
