import { PgBoss, type ConstructorOptions } from 'pg-boss';
import { PGBOSS_SCHEMA, QUEUES } from '@retorna/core/jobs';
import type { SuppressionKeyring } from '@retorna/core/config';
import { createDatabase } from '@retorna/db';
import { exampleHandler } from './jobs/example';
import { filePurgeSweepHandler } from './jobs/file-purge-sweep';
import { importHandler } from './jobs/import';

/** Expressão cron do varredor B1 (G-20: a cada 15 min, UTC, `missed: 'once'`). */
export const FILE_PURGE_SWEEP_CRON = '*/15 * * * *';
export const FILE_PURGE_SWEEP_SCHEDULE_OPTIONS = {
  tz: 'UTC',
  missed: 'once',
} as const;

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
  /** Somente testes: expressão cron do sweep (ex.: `* * * * *`); o padrão é G-20. */
  sweepCronOverride?: string;
  /** Somente testes: pausa entre jobs do sweep (simula tique longo). */
  sweepHoldBetweenJobsMs?: number;
}

/**
 * Cria o worker com o papel retorna_worker. Não executa migrações nem cria filas
 * (isso é do papel de migração): `migrate` e `createSchema` ficam desligados.
 * Com `schedule: true`, o worker é o timekeeper do sistema (primeiro job
 * recorrente: o varredor B1) — o registro do schedule é re-feito em `start()`.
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
    schedule: true,
    reindex: false,
    ...opts.bossOverrides,
  });

  async function start() {
    boss.on('error', (e) => console.error('pg-boss:', e.message));
    await boss.start();
    // B1 (§5.3 registro (b)): re-registro idempotente do schedule. Sem a
    // fila, `schedule` lança (`Queue ... not found`) — loga sem derrubar o
    // boot (L8); o registro (a) do migrate garante a fila antes do deploy.
    // Cron de teste com campo de segundos exige `precision: 'second'`.
    const cron = opts.sweepCronOverride ?? FILE_PURGE_SWEEP_CRON;
    const precision = cron.trim().split(/\s+/).length === 6 ? 'second' : 'minute';
    try {
      await boss.schedule(
        QUEUES.sweep.name,
        cron,
        {},
        {
          ...FILE_PURGE_SWEEP_SCHEDULE_OPTIONS,
          precision,
        },
      );
    } catch (e) {
      console.error(
        JSON.stringify({
          event: 'worker.sweep_schedule_failed',
          queue: QUEUES.sweep.name,
          code: (e as { code?: string }).code,
        }),
      );
    }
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
      await boss.work(
        QUEUES.sweep.name,
        { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
        filePurgeSweepHandler(db, { holdBetweenJobsMs: opts.sweepHoldBetweenJobsMs }),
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
