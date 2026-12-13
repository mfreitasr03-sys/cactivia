# Auditoria completa — Pacote B (banco e filas)

Correções da Etapa 1 da auditoria completa (2026-12-13), sem fechar gate.
Migration `0029_auditoria_pacote_b` (journal crescente, snapshot gerado).

## Banco — segunda barreira

- **Default privileges revogados** no schema `app` (e para a web no
  `pgboss`): tabela ou sequência futura nasce sem acesso
  (fail-closed); cada migration concede o mínimo explicitamente. O worker
  mantém default de DML só nas tabelas do `pgboss`, porque partições de job
  e a fila interna do timekeeper nascem no start dele, fora do migrate.
- **Intenção de expurgo não forjável:** policy de INSERT em
  `file_purge_intents` exige membership ativa owner/admin do usuário do
  contexto (funções controladas seguem o canal próprio). A função
  `purge_import_job_files`, chamada pela web, exige a mesma membership —
  antes, qualquer sessão com o GUC da organização disparava o expurgo.
- **`erasure_requests` não forjável:** INSERT exige `requested_by` igual ao
  usuário do contexto, membership owner/admin ativa e contato existente na
  organização.
- **Metadata de auditoria com allowlist por ação**, no serviço
  (`packages/core/src/audit`) e no banco (trigger
  `audit_log_metadata_guard`, teto de 8 KiB): chave fora da lista — canal
  de PII para o log permanente — é recusada inclusive em INSERT direto.
  Ação nova exige entrada nos dois lugares, na mesma PR.

## Filas — pg-boss

- **Grants mínimos enumerados** no migrate: a web só lê `version`/`queue`
  e lê/insere `job` e partições; o worker tem DML só nas tabelas
  operacionais enumeradas e nas partições de job, sem apagar fila nem
  gravar `version` — sem grant amplo em `all tables` (médio da auditoria
  desta PR: o grant amplo anulava a enumeração). Default privileges de DML
  do worker seguem só para partição de job nova nascer utilizável. Funções
  do schema restritas ao runtime (`job_now`, `job_table_format` para
  worker/app; `create_queue` só do worker, que o timekeeper chama no
  start para a fila interna); `delete_queue`/`job_table_run*` são DDL só
  do migrador, sem EXECUTE para worker/app nem via PUBLIC. Tabela nova de upgrade nasce
  sem acesso da web até entrar na lista.
- **Heartbeat do lease da importação:** fila espera batimento a cada 120 s
  (`heartbeatSeconds`), worker renova a cada 30 s; o lease de 900 s segue.
  Importação longa não é dada como morta nem reentregue em paralelo, e
  worker morto é detectado em ~2 min, não em 15.
  **Ordem de deploy obrigatória:** (1) worker novo primeiro (renova o
  batimento; sem `heartbeatSeconds` na fila ainda, é inofensivo);
  (2) migrate depois (aplica `heartbeatSeconds: 120` na fila e os grants);
  (3) web por último. Inverter 1 e 2 faz o monitor expirar importação em
  andamento em 120 s, porque o worker antigo não renova. Na dúvida, pausar
  importações na janela e conferir a fila antes de liberar.
- **Reconciliador de `queued`:** a cada tique do varredor (15 min), o
  worker descobre importações presas em `queued` há mais de 5 min
  (`list_queued_imports`, só ids) e republica pela publicação idempotente
  existente. Publicação perdida entre declaração e envio não deixa mais o
  job na fila para sempre.

## Upload — teto e quota

- **Teto de 64 partes por arquivo** (serviço + CHECK no banco): partes de
  1 byte não transformam o limite de 20 MiB em milhões de linhas. O cliente
  envia partes de 4 MiB (≤6).
- **Quota por organização:** no máximo 10 uploads simultâneos e 100 MiB em
  partes de jobs `uploading`, serializada por trava consultiva; estouro
  responde `upload_quota_exceeded` (429).

## Supressão — release

- **Só owner/admin** libera block (operator cria block, não libera).
- **Reautenticação recente obrigatória:** carimbo do claim `amr` do JWT
  verificado dentro de 10 minutos; sem carimbo ou fora da janela,
  `reauth_required` (403) — sessão antiga não reabre canal de contato.

## Retenção de `erasure_requests` (PD-13 aberto)

Mecanismo parametrizado `app.purge_erasure_requests(prazo_dias)`, só do
worker, sem prazo embutido e **sem agendamento**: limpa identidades e
remove solicitações terminais além do prazo informado. O prazo definitivo
é decisão jurídica (PD-13) — este pacote não fecha o gate nem roda nada
sozinho.

## Fora deste pacote

MFA completo, rate limit de auth, batching de importação/recovery e F4
Playwright mobile — Pacote C, com decisões próprias. Depois, a Etapa 2 da
auditoria reverifica o conjunto.
