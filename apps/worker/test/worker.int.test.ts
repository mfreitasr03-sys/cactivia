import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@retorna/core/jobs';
import { createDatabase } from '@retorna/db';
import { createWorker } from '../src/worker';
import { bossClient, effectCount, exited, spawnWorker, urls, waitFor } from './helpers';
import { TEST_HMAC_CURRENT_VERSION, TEST_HMAC_KEYS, TEST_KEYRING } from './helpers';

// O worker-filho (run-worker.ts) espelha o main.ts e falha sem keyring.
process.env['SUPPRESSION_HMAC_KEYS'] ??= TEST_HMAC_KEYS;
process.env['SUPPRESSION_HMAC_CURRENT_VERSION'] ??= TEST_HMAC_CURRENT_VERSION;

const verify = createDatabase(urls.worker, 'test-verify');
let migratorBoss: PgBoss;
let appBoss: PgBoss;
const children: ChildProcess[] = [];

beforeAll(async () => {
  migratorBoss = await bossClient(urls.migrator);
  appBoss = await bossClient(urls.app);
});
afterAll(async () => {
  children.forEach((c) => c.exitCode === null && c.kill('SIGKILL'));
  await appBoss.stop({ graceful: false, close: true });
  await migratorBoss.stop({ graceful: false, close: true });
  await verify.$client.end();
});

const jobState = (boss: PgBoss, queue: string, id: string) =>
  boss.getJobById(queue, id).then((j) => j?.state);

/** Fila curta, criada pelo papel de migração (o worker não cria filas). */
async function createTestQueue() {
  const name = `ops-test-${randomUUID().slice(0, 8)}`;
  await migratorBoss.createQueue(name, { expireInSeconds: 3, retryLimit: 3, retryDelay: 0 });
  return name;
}

describe('worker (pg-boss + idempotência de negócio)', () => {
  it('o papel app consegue enfileirar; o worker processa', async () => {
    const worker = createWorker({
      connectionString: urls.worker,
      pollingIntervalSeconds: 0.5,
      suppressionKeyring: TEST_KEYRING,
    });
    await worker.start();
    try {
      const key = randomUUID();
      const id = await appBoss.send(QUEUES.example.name, { key });
      expect(id).toBeTruthy();
      await waitFor(
        async () => (await jobState(appBoss, QUEUES.example.name, id!)) === 'completed',
        {
          what: 'job concluído',
        },
      );
      expect(await effectCount(verify, key)).toBe(1);
    } finally {
      await worker.stop();
    }
  });

  it('jobs duplicados com a mesma chave de negócio geram um único efeito', async () => {
    const worker = createWorker({
      connectionString: urls.worker,
      pollingIntervalSeconds: 0.5,
      suppressionKeyring: TEST_KEYRING,
    });
    await worker.start();
    try {
      const key = randomUUID();
      const ids = await Promise.all(
        [1, 2, 3].map(() => appBoss.send(QUEUES.example.name, { key })),
      );
      await waitFor(
        async () => {
          const states = await Promise.all(
            ids.map((id) => jobState(appBoss, QUEUES.example.name, id!)),
          );
          return states.every((s) => s === 'completed');
        },
        { what: 'três jobs concluídos' },
      );
      expect(await effectCount(verify, key)).toBe(1);
    } finally {
      await worker.stop();
    }
  });

  it('recupera job após queda do worker (SIGKILL) sem duplicar efeito', async () => {
    const queue = await createTestQueue();
    const key = randomUUID();
    const id = (await appBoss.send(queue, { key }))!;

    const a = await spawnWorker({ TEST_QUEUE: queue, TEST_HOLD_MS: '60000' });
    children.push(a);
    await waitFor(async () => (await jobState(appBoss, queue, id)) === 'active', {
      what: 'job ativo',
    });
    a.kill('SIGKILL');
    await exited(a);
    expect(await effectCount(verify, key)).toBe(0); // transação desfeita

    const b = await spawnWorker({ TEST_QUEUE: queue });
    children.push(b);
    await waitFor(async () => (await jobState(appBoss, queue, id)) === 'completed', {
      what: 'job recuperado e concluído',
      timeoutMs: 45_000,
    });
    const job = await appBoss.getJobById(queue, id);
    expect(job?.retryCount).toBeGreaterThanOrEqual(1);
    expect(await effectCount(verify, key)).toBe(1);
    b.kill('SIGTERM');
    expect(await exited(b)).toBe(0);
  });

  it('SIGTERM espera o job em andamento terminar antes de sair', async () => {
    const queue = await createTestQueue();
    const key = randomUUID();
    const id = (await appBoss.send(queue, { key }))!;
    const w = await spawnWorker({ TEST_QUEUE: queue, TEST_HOLD_MS: '1500' });
    children.push(w);
    await waitFor(async () => (await jobState(appBoss, queue, id)) === 'active', {
      what: 'job ativo',
    });
    w.kill('SIGTERM');
    expect(await exited(w)).toBe(0);
    expect(await jobState(appBoss, queue, id)).toBe('completed');
    expect(await effectCount(verify, key)).toBe(1);
  });
});
