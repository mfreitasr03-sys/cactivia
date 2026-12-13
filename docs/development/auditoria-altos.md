# Auditoria de altos — fatia de código (batching, pools, fila, readiness)

Correção cirúrgica dos itens de código da auditoria minuciosa que não
duplicam o Pacote B (mergeado) nem a fase WhatsApp. Sem mudança de contrato,
RLS, schema ou regra de negócio.

## O que mudou e por quê

1. **Staging da importação em lotes** (`consolidate.ts`): era um INSERT por
   linha encenada; agora multi-row de 500 linhas, mesma transação e mesmo
   `on conflict do nothing`. No erro estrutural, o lote pendente é gravado
   antes de retornar, preservando a evidência (§12.4). Benchmark de
   contagem de queries (antes → depois): 24 linhas 24→1, 1.000→2,
   10.000→20, 100.000→200 inserts. A consolidação por linha (identidade,
   observações, permissões) continua — batching completo dela é etapa
   própria; aqui também as chaves de identidade passaram a uma query por
   tipo (`= any(...)`), não uma por chave.
2. **Pools com tetos** (`client.ts`, web, worker): `max`,
   `connectionTimeoutMillis` e `idleTimeoutMillis` explícitos; web ganha
   `statement_timeout` de 30 s e transação ociosa de 60 s. O worker não
   ganha teto de statement (consolidação longa é legítima; lease +
   heartbeat limitam o job), só transação ociosa de 120 s. O pool do
   pg-boss do worker também ganha teto e prazo de conexão.
3. **Dead-letter da importação** (`queues.ts`): fila
   `retorna-import-dead-letter` (sem consumo automático, retry 0) recebe o
   payload após esgotar os retries, para inspeção/replay manual. É criada
   antes da fila de importação no migrate (ordem do objeto).
4. **Readiness do worker** (`health.ts`): `/health` segue liveness;
   `/ready` consulta o banco com teto de 2 s e responde 503 sem detalhe
   quando a dependência não responde.

## Fora desta fatia (declarado)

- MFA enrollment completo (UI/fluxo TOTP) — a trava que impede ligar a
  flag sem enrollment já está na main; enrollment é etapa própria.
- Batching da consolidação por linha e recovery assíncrono.
- Monitor/alerta sobre a dead-letter e shutdown do worker acima de 30 s.
