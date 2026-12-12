// Etapa 2.7c-3, B1/X1 — isolamento da suíte de integração (R2-MÉDIO-1).
//
// Executado antes de CADA arquivo de integração (setupFiles do projeto
// `integration` em vitest.config.ts): trunca as duas tabelas do mecanismo
// de expurgo para que nenhuma intenção `pending` sobreviva de outro
// arquivo nem de outra execução.
//
// Sem este reset, as intenções acumulam entre execuções: o varredor
// processa no máximo 100 jobs/tique, do mais antigo para o mais novo, e
// intenções recusadas/não-terminais nunca saem de `pending`. Com o backlog
// acima de ~100, uma intenção recém-semeada fica faminta para sempre e os
// testes L8–L15 falham deterministicamente (auditoria da PR #26, rodada 2,
// que mediu 215 jobs pendentes no banco acumulado).
//
// TRUNCATE — e não DELETE: o migrator é dono das tabelas, e TRUNCATE não é
// afetado por RLS. DELETE como migrator bateria no FORCE RLS de
// `app.file_purge_intents` sem GUC (a policy chama
// `app.current_organization_id()`, que lança sem contexto). Nada referencia
// essas tabelas, então não é preciso CASCADE. A ordem (intenções, depois o
// registro derivado) segue a dependência lógica.
//
// O reset acontece no início do arquivo, nunca no meio: os testes de um
// arquivo dependem do estado que eles mesmos criam (T0/T2/T2b, por
// exemplo), e cada arquivo semeia as próprias fixtures.
//
// Só infraestrutura de testes: não toca código de produto, migrations, RLS,
// grants ou contratos. Usa SOMENTE o papel migrator — nunca admin.

import pg from 'pg';
import { urls } from './env';

const pool = new pg.Pool({ connectionString: urls.migrator });
try {
  // Etapa 2.7c-5: idem para as solicitações de exclusão assíncrona e o
  // registro derivado — uma solicitação `pending` de outro arquivo seria
  // processada pelo executor/monitor (M8) de outro arquivo e vazaria estado
  // entre arquivos (mesma justificativa R2-MÉDIO-1 acima).
  await pool.query(
    `TRUNCATE TABLE app.file_purge_intents, ops.pending_purge_orgs,
       app.erasure_requests, ops.pending_erasure_orgs;`,
  );
} finally {
  await pool.end();
}
