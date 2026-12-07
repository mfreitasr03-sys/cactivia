import { PgBoss, type ConstructorOptions } from 'pg-boss';
import { PGBOSS_SCHEMA, QUEUES } from '@retorna/core/jobs';
import type { SuppressionKeyring } from '@retorna/core/config';
import { createDatabase } from '@retorna/db';
import { exampleHandler } from './jobs/example';
import { importHandler } from './jobs/import';

export interface WorkerOptions {
  connectionString: string;
  /** Keyring de supressão (Etapa 2.7c-2): obrigatório — o gate falha fechado sem ele. */
  suppressionKeyring: SuppressionKeyring;
  name?: string;
  /** Somente para testes (intervalos curtos de supervisão). */
  bossOverrides?: Partial<ConstructorOptions>;
  pollingIntervalSeconds?: number;
  /** Somente testes: fila alternativa e simulação de processamento longo. */
  testQueueName?: string;
  testHoldTransactionMs?: number;
  /** Somente testes: segura a transação de consolidação da importação. */
  importHoldTransactionMs?: number;
}

/**
 * Cria o worker com o papel retorna_worker. Não executa migrações nem cria filas
 * (isso é do papel de migração): `migrate` e `createSchema` ficam desligados.
 */
export function createWorker(opts: WorkerOptions) {
  const db = createDatabase(opts.connectionString, opts.name ?? 'retorna-worker');
  const boss = new PgBoss({
    connectionString: opts.connectionString,
    application_name: opts.name ?? 'retorna-worker',
    schema: PGBOSS_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: true,
    schedule: false,
    reindex: false,
    ...opts.bossOverrides,
  });

  async function start() {
    boss.on('error', (e) => console.error('pg-boss:', e.message));
    await boss.start();
    await boss.work(
      opts.testQueueName ?? QUEUES.example.name,
      { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
      exampleHandler(db, { holdTransactionMs: opts.testHoldTransactionMs }),
    );
    if (!opts.testQueueName) {
      await boss.work(
        QUEUES.import.name,
        { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
        importHandler(db, {
          holdTransactionMs: opts.importHoldTransactionMs,
          keyring: opts.suppressionKeyring,
        }),
      );
    }
  }

  /** Encerramento limpo: para de buscar jobs, espera os ativos e fecha conexões. */
  async function stop(timeoutMs = 30_000) {
    await boss.stop({ graceful: true, close: true, timeout: timeoutMs });
    await db.$client.end();
  }

  return { boss, db, start, stop };
}
