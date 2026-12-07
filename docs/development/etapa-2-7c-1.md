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

Negócios (D-2): com empresa, desvínculo + `title`/`loss_reason_raw` nulos e
`raw={}`; `dealsRemoved` entra no total de registros afetados do limite D4.
**Sem empresa, o negócio é removido**: o CHECK `deals_owner` exige que todo
negócio pertença a um contato ou a uma empresa — desvincular seria
impossível; a contagem `dealsRemoved` registra o caso na auditoria.
**Exceção pendente de decisão do produto**: aceitar essa remoção como
exceção ao D-2 original ainda **não** foi autorizado; o comportamento está
implementado e documentado, aguardando a decisão (alternativas e
consequências no relatório do PR #22).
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

## Pendências herdadas

- J-1 (jurídico/produto, NÃO resolvida): identificação de MEI/empresa
  individual e destino de `companies.name`/`document` nesses casos.
- Exceção D-2 (`dealsRemoved`): remoção de negócios sem empresa aguarda
  decisão do produto.
- J-2/PD-13: retenção dos HMACs `erasure` e do evento de auditoria.
- Expurgo de bytes dos arquivos: PR 2.7c-3 (o desfecho já sinaliza
  `filePurge: 'pending'`).
