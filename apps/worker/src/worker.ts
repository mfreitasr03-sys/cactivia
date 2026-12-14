import { PgBoss, type ConstructorOptions } from 'pg-boss';
import { PGBOSS_SCHEMA, QUEUES } from '@retorna/core/jobs';
import type { SuppressionKeyring } from '@retorna/core/config';
import { sql } from 'drizzle-orm';
import { createDatabase } from '@retorna/db';
import type { ImportPublisher, ImportPublisherJob } from '@retorna/core/imports';
import type { RetentionConfig } from '@retorna/core/policy';
import { exampleHandler } from './jobs/example';
import { erasureAsyncHandler } from './jobs/erasure-async';
import { filePurgeSweepHandler } from './jobs/file-purge-sweep';
import { importHandler } from './jobs/import';
import { whatsappInboundHandler } from './jobs/whatsapp-inbound';

/** Expressão cron do varredor B1 (G-20: a cada 15 min, UTC, `missed: 'once'`). */
export const FILE_PURGE_SWEEP_CRON = '*/15 * * * *';
export const FILE_PURGE_SWEEP_SCHEDULE_OPTIONS = {
  tz: 'UTC',
  missed: 'once',
} as const;

/** Expressão cron do executor de exclusão assíncrona (2.7c-5, D-3: 15 min). */
export const ERASURE_ASYNC_CRON = '*/15 * * * *';
export const ERASURE_ASYNC_SCHEDULE_OPTIONS = {
  tz: 'UTC',
  missed: 'once',
} as const;

export interface WorkerOptions {
  connectionString: string;
  /** Keyring de supressão (Etapa 2.7c-2): obrigatório — o gate falha fechado sem ele. */
  suppressionKeyring: SuppressionKeyring;
  name?: string;
  /**
   * Configuração injetável do pg-boss: sobrescreve os padrões de
   * supervisão/conexão definidos em `createWorker`. Não é um hook
   * exclusivo de teste. Restrição: não deve ser usada para reativar
   * `migrate` ou `createSchema`, nem para alterar `schema` — o worker
   * deliberadamente não executa migrações nem cria o schema (isso é do
   * papel de migração).
   */
  bossOverrides?: Partial<ConstructorOptions>;
  /**
   * Configuração: intervalo de polling das filas, em segundos
   * (padrão: 2). Não é um hook exclusivo de teste.
   */
  pollingIntervalSeconds?: number;
  /** Somente testes: fila alternativa e simulação de processamento longo. */
  testQueueName?: string;
  testHoldTransactionMs?: number;
  /** Somente testes: segura a transação de consolidação da importação. */
  importHoldTransactionMs?: number;
  /**
   * Configuração: expressão cron do sweep; o padrão é G-20
   * (`FILE_PURGE_SWEEP_CRON`). Não é um hook exclusivo de teste.
   */
  sweepCronOverride?: string;
  /** Somente testes: pausa entre jobs do sweep (simula tique longo). */
  sweepHoldBetweenJobsMs?: number;
  /**
   * Retenção parametrizada (2.7c-4): prazos em dias definidos por env.
   * Ausente/vazio = nenhum expurgo executa (fail-closed, PD-13 aberto).
   */
  retention?: RetentionConfig;
}

/**
 * Cria o worker com o papel retorna_worker. Não executa migrações nem cria filas
 * (isso é do papel de migração): `migrate` e `createSchema` ficam desligados.
 * Com `schedule: true`, o worker é o timekeeper do sistema (primeiro job
 * recorrente: o varredor B1) — o registro do schedule é re-feito em `start()`.
 */
export function createWorker(opts: WorkerOptions) {
  const db = createDatabase(opts.connectionString, opts.name ?? 'retorna-worker', {
    max: 10,
    connectionTimeoutMs: 10_000,
    idleTimeoutMs: 30_000,
    // Sem statement/query timeout: consolidação longa é legítima e o lease +
    // heartbeat da fila já limitam o job; transação ociosa, porém, tem teto.
    idleInTransactionSessionTimeoutMs: 120_000,
  });
  const boss = new PgBoss({
    connectionString: opts.connectionString,
    application_name: opts.name ?? 'retorna-worker',
    schema: PGBOSS_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: true,
    schedule: true,
    max: 10,
    connectionTimeoutMillis: 10_000,
    reindex: false,
    ...opts.bossOverrides,
  });

  // Publicador para o reconciliador de `queued` (Pacote B): mesmo protocolo
  // da web (send com id = jobId; leitura direta por PK em pgboss.job).
  const importPublisher: ImportPublisher = {
    async send(queueName, data, options) {
      return boss.send(queueName, data, options);
    },
    async getJobById(id) {
      const { rows } = await db.execute<ImportPublisherJob>(sql`
        select id, name, state, data from pgboss.job where id = ${id}`);
      return rows[0];
    },
  };

  async function start() {
    boss.on('error', (e) => console.error('pg-boss:', e.message));
    await boss.start();
    // B1 (§5.3 registro (b)): re-registro idempotente do schedule. Sem a
    // fila, `schedule` lança (`Queue ... not found`) — loga sem derrubar o
    // boot (L8); o registro (a) do migrate garante a fila antes do deploy.
    const schedules = [
      {
        queue: QUEUES.sweep.name,
        cron: opts.sweepCronOverride ?? FILE_PURGE_SWEEP_CRON,
        options: FILE_PURGE_SWEEP_SCHEDULE_OPTIONS,
        failedEvent: 'worker.sweep_schedule_failed',
      },
      {
        queue: QUEUES.erasureAsync.name,
        cron: ERASURE_ASYNC_CRON,
        options: ERASURE_ASYNC_SCHEDULE_OPTIONS,
        failedEvent: 'worker.erasure_async_schedule_failed',
      },
    ];
    for (const schedule of schedules) {
      // Cron de teste com campo de segundos exige `precision: 'second'`.
      const precision = schedule.cron.trim().split(/\s+/).length === 6 ? 'second' : 'minute';
      try {
        await boss.schedule(
          schedule.queue,
          schedule.cron,
          {},
          {
            ...schedule.options,
            precision,
          },
        );
      } catch (e) {
        console.error(
          JSON.stringify({
            event: schedule.failedEvent,
            queue: schedule.queue,
            code: (e as { code?: string }).code,
          }),
        );
      }
    }
    await boss.work(
      opts.testQueueName ?? QUEUES.example.name,
      { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
      exampleHandler(db, { holdTransactionMs: opts.testHoldTransactionMs }),
    );
    if (!opts.testQueueName) {
      await boss.work(
        QUEUES.import.name,
        {
          batchSize: 1,
          pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2,
          // Heartbeat do lease (Pacote B): renova a cada 30 s; a fila espera
          // batimento a cada 120 s e expira em 900 s — importação longa não
          // é dada como morta nem reentregue em paralelo.
          heartbeatRefreshSeconds: 30,
        },
        importHandler(db, {
          holdTransactionMs: opts.importHoldTransactionMs,
          keyring: opts.suppressionKeyring,
        }),
      );
      await boss.work(
        QUEUES.sweep.name,
        { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
        filePurgeSweepHandler(db, {
          holdBetweenJobsMs: opts.sweepHoldBetweenJobsMs,
          importPublisher,
        }),
      );
      await boss.work(
        QUEUES.whatsappInbound.name,
        { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
        whatsappInboundHandler(db, { keyring: opts.suppressionKeyring }),
      );
      await boss.work(
        QUEUES.erasureAsync.name,
        { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
        erasureAsyncHandler(db, { keyring: opts.suppressionKeyring, retention: opts.retention }),
      );
    }
  }

  /** Encerramento limpo: para de buscar jobs, espera os ativos e fecha conexões. */
  async function stop(timeoutMs = 30_000) {
    await boss.stop({ graceful: true, close: true, timeout: timeoutMs });
    await db.$client.end();
  }

  async function isReady(): Promise<boolean> {
    try {
      await db.execute(sql`select 1`);
      return true;
    } catch {
      return false;
    }
  }

  return { boss, db, start, stop, isReady };
}
