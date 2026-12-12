# Etapa 2.7c-5 — Exclusão assíncrona acima do teto síncrono

Implementa a exclusão de contato quando o volume afetado passa do teto
síncrono D4 (20 mil registros): em vez de recusar com
`erasure_requires_async` sem efeito, o serviço registra uma **solicitação
durável** e um executor no worker apaga em fases, em lotes, até o
fechamento atômico (auditoria + intenções de expurgo + DELETE do contato).

Decisões D-1 a D-9 aprovadas por Marlon em 2026-12-10; implementação
autorizada em 2026-12-11, com **D-5 na opção (c)** — solicitação durável +
função controlada, sem assinatura Ed25519 — e **D-4 na opção (a)** —
função controlada com ator `system` (ressalva jurídica registrada como
risco residual, ver abaixo).

Fora do escopo: rota/tela (2.7c-4), abandono automático, retenção/purge de
`erasure_requests` (J-2/PD-13), executor completo de retenção/abandono,
deploy/staging/produção e fechamento de gates.

## Como funciona

1. `eraseContact` tenta o caminho síncrono como antes. Se o volume passa
   do teto, a tentativa nada escreve (rollback) e, em transação separada,
   o serviço insere a solicitação em `app.erasure_requests` com contagens,
   identidades/tuplas HMAC, jobs de expurgo descobertos e o solicitante.
   O desfecho `erasure_requires_async` passa a carregar `requestId`.
   Se já existe solicitação ativa para o contato, o desfecho é
   `erasure_async_pending` com o `requestId` existente (dedupe pela UNIQUE
   parcial `(organization_id, contact_id) WHERE status IN
   ('pending','processing')`). Falha ao criar a solicitação é exceção
   operacional — nunca um `requires_async` silencioso (fail-closed).
2. O executor roda na fila própria `retorna-erasure-async` (pg-boss),
   schedule `*/15 * * * *` UTC `missed: 'once'` registrado no migrate e
   re-registrado idempotentemente no `start()` do worker (padrão do
   varredor B1). Lease 600 s, `retryLimit: 1`, `retryDelay: 60`, backoff.
3. Descoberta sem PII pelo registro derivado `ops.pending_erasure_orgs`
   (padrão 0023), mantido por função controlada a cada transição.
4. Fases, cada uma em transação própria com progresso durável:
   `suppressions` (blocks `erasure` all/all a partir das tuplas; identidades
   novas da janela entram via refresh validado) → `staging` (DELETE em
   lotes de 5.000 pelo mesmo predicado da 0019) → `deals` (desvínculo
   sanitizado com empresa; anonimização sem empresa) → `records`
   (permissões da folha para a raiz — a FK `supersedes` é `NO ACTION` e
   lote por id cortava a cadeia, travando a fase (A-1 das auditorias da
   PR #29); canais só depois de esgotar as permissões, para nenhuma
   permissão morrer por CASCADE sem contar (A-1b) —, timeline,
   observações, refs, canais) → `closing`
   (recontagem com a mesma definição da 0019 + re-scan de `raw`; divergência
   volta a `suppressions`, limite de 3 voltas → `failed`/
   `closing_divergence`) → `finalize` (transação única: revalida zero,
   grava auditoria `contact.erased` ator `system` com `requestedBy` e
   `asyncRequestId` no metadata, cria intenções `file_purge_intents
   source='erasure'`, apaga o contato, limpa `identities`, marca
   `completed`). Depois do fechamento, a variante worker do S1 tenta
   expurgar jobs terminais; o que restar fica para o varredor B1.
5. Erro transitório de fase: volta a `pending` com `attempts + 1` e
   `last_error` só com o código (sem PII), sem teto de tentativas — quem
   alerta é o M8. Recusa de função controlada é desfecho, sem `attempts`.
   Fase sem progresso (lote de 0 com restante > 0) vira erro `no_progress`
   em vez de girar dentro do orçamento.
6. Orçamentos: lote 5.000, `statement_timeout` 10 s e `lock_timeout` 5 s por
   fase, orçamento do tique 300 s, teto de 100 solicitações por tique.
   Locks consultivos de identidade por fase, em ordem lexicográfica (B2),
   mais lock por solicitação contra executores concorrentes.

## Privilégios (D-5 opção c)

O worker **não** tem DELETE/UPDATE direto em tabelas de negócio nem INSERT
em `erasure_requests`. Toda escrita de fase é função `SECURITY DEFINER`
(`SET search_path = app, pg_catalog`, sem SQL dinâmico, EXECUTE só para
`retorna_worker`) que revalida tenant, solicitação ativa e fase; recusa é
desfecho jsonb sem efeito parcial. Grants da tabela: app SELECT+INSERT;
worker SELECT + UPDATE só de `status`/`attempts`/`last_error`/`updated_at`
(registrar a tentativa e devolver a `pending`); monitor SELECT só
`(status, created_at)` para o M8 (policy global dedicada, padrão da
exceção D-4 da 0024). Uma guarda de transição (trigger `BEFORE UPDATE`,
função `SECURITY INVOKER`) recusa qualquer mudança de
`status`/`phase`/`completed_at` fora das funções controladas — SQL direto
do worker não conclui, não falha e não pula fase escondendo a
solicitação do M8 (spec §2.4; achado médio das auditorias da PR #29).
`contact_id` não tem FK: a solicitação precisa
sobreviver ao DELETE do contato.

Duas funções recebem dados do executor além de identificadores, sempre
validados internamente: `async_erasure_refresh_identities` (tuplas HMAC —
a chave nunca sai do servidor e o banco não pode derivar HMAC; o conjunto
precisa ser exatamente o snapshot atual do contato) e
`async_erasure_merge_purge_jobs` (jobs do re-scan de fechamento — a
normalização de `raw` é TypeScript; jobs precisam pertencer à org).

A fase `records` precisou de policies de DELETE estreitas em
`timeline_events`, `field_observations` e `communication_permissions`
(nasceram append-only; no caminho síncrono quem apaga é o CASCADE):
só `TO retorna_migrator` (o dono das funções controladas) e só na org do
GUC. Nenhum papel de execução ganhou DELETE direto.

## Monitor M8 e CLI manual

- **M8**: idade da solicitação `pending`/`processing` mais antiga >
  2× o intervalo do executor (30 min), severidade alta, no veredito e nos
  exit codes existentes. Limiar obrigatório e sem default:
  `monitor:check --max-erasure-request-age-minutes 30` (fail-closed antes
  de conectar, padrão dos demais limiares).
- **CLI**: `pnpm db:erasure-async -- --org <uuid> [--request <uuid>]
  [--limit 100] [--dry-run]` processa as solicitações ativas de uma org;
  `--requeue-failed` recoloca uma `failed` em `pending`. Exatamente uma
  org, UUID validado, resumo JSON sem PII.

## Benchmark T12

`pnpm --filter @retorna/core bench:erasure-async` semeia 25 mil, 50 mil,
100 mil e 250 mil linhas de staging + negócios em volume (volume/10) +
cadeia `supersedes` de permissões acima do lote (`batchSize + 1.000`),
cria a solicitação pelo caminho real e executa fase a fase medindo cada
lote. Critério: lote mais lento ≤ 5 s (folga ≥ 2× sobre o
`statement_timeout` de 10 s).

A primeira medição reprovou (timeout de 10 s já em 25 mil) e levou a três
correções na migration 0025, todas medidas: índice GIN
`import_rows_normalized_gin_idx` + predicado de staging como contenção do
documento inteiro (equivalente ao da 0019); índices
`(organization_id, import_row_id)` nas três FKs SET NULL para
`import_rows` (os triggers custavam ~2 s por lote de 5 mil); DELETE de
staging via `IN (subquery)` (bitmap) em vez de `USING` (nested loop por
PK) e recontagem só no lote parcial. Números finais abaixo, medidos no
banco local de desenvolvimento (PostgreSQL 17, mesma máquina dos testes;
seed e solicitação fora do `totalMs` do executor).

| staging | negócios | seed | solicitação | executor | chamadas | lote mais lento |
| ------: | -------: | ---: | ----------: | -------: | -------: | --------------: |
| 25.000 | 2.500 | 12,4 s | 0,9 s | 8,9 s | 11 | 2.103 ms |
| 50.000 | 5.000 | 38,1 s | 2,4 s | 31,7 s | 16 | 4.731 ms |
| 100.000 | 10.000 | 35,7 s | 1,5 s | 29,1 s | 26 | 1.819 ms |
| 250.000 | 25.000 | 79,0 s | 1,1 s | 24,0 s | 58 | 713 ms |

Todos os volumes completaram; o lote mais lento (4.731 ms, no volume de
50 mil, medido com a suíte unitária rodando em paralelo na mesma máquina)
ficou abaixo do teto de 5.000 ms. A fase dominante é `staging`
(7,9–28,5 s no total por volume); `deals`/`records`/`closing`/`finalize`
ficaram abaixo de 1 s por chamada em todos os volumes. Uma solicitação de
250 mil linhas fecha em ~24 s de executor — muito abaixo do orçamento de
300 s do tique.

Os lotes/orçamentos propostos (5.000 / 10 s / 300 s / 100 por tique) foram
mantidos.

Correção pós-auditoria (A-1/A-1b + guarda do status, PR #29): a tabela
acima é da medição original, sem permissões semeadas — o buraco que
escondia o A-1. Com a cadeia de 6.000 permissões semeada, o volume de
25 mil foi remedido no banco local: completou, lote mais lento de
309 ms, fase `records` em 60 chamadas (3,6 s) apagando folha→raiz,
executor total de 5,7 s. Sensibilidade conhecida: o primeiro lote de
`staging` logo após a inserção em massa pode estourar o
`statement_timeout` sob contenção de CPU (pending list do GIN); o desenho
absorve como erro transitório e o próximo tique retoma.

## Riscos residuais e desvios

- **D-4 jurídico**: o evento de fechamento tem ator `system`; a autoria
  humana vive na solicitação e no metadata (`requestedBy`). Se o jurídico
  exigir membership vigente no instante da conclusão, o fechamento precisa
  de uma checagem adicional (ressalva registrada na deliberação).
- **D-5 garantia**: sem assinatura, a garantia é composta — solicitação
  durável criada só pelo app sob RLS + funções controladas que revalidam
  tudo + grants mínimos. Um comprometimento do papel worker não cria
  solicitação nem apaga contato fora de uma solicitação ativa.
- **Estados parciais** entre fases são inerentes ao desenho em lotes:
  visíveis pela solicitação, pelo M8 e pela CLI; suppressions entram na
  primeira fase para fechar a janela de reimportação.
- **`identities`** guarda PII/tuplas enquanto a solicitação está ativa ou
  `failed` (necessário para predicados e blocks); é limpo no fechamento.
  Retenção de solicitações concluídas/falhas segue J-2/PD-13, sem purge
  nesta etapa.
- **`processing` sem timeout interno**: um executor morto no meio deixa a
  solicitação `processing`; o próximo tique retoma da fase gravada e o M8
  alerta se envelhecer além de 30 min.
- Validação em staging e drill continuam pendentes; nenhum gate foi
  fechado por esta etapa.
