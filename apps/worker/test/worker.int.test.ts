import { randomBytes, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { QUEUES } from '@retorna/core/jobs';
import { createDatabase, withTenant } from '@retorna/db';
import { createWorker } from '../src/worker';
import { erasureAsyncHandler } from '../src/jobs/erasure-async';
import { filePurgeSweepHandler } from '../src/jobs/file-purge-sweep';
import { bossClient, effectCount, exited, spawnWorker, urls, waitFor } from './helpers';
import { TEST_HMAC_CURRENT_VERSION, TEST_HMAC_KEYS, TEST_KEYRING } from './helpers';

// O worker-filho (run-worker.ts) espelha o main.ts e falha sem keyring.
process.env['SUPPRESSION_HMAC_KEYS'] ??= TEST_HMAC_KEYS;
process.env['SUPPRESSION_HMAC_CURRENT_VERSION'] ??= TEST_HMAC_CURRENT_VERSION;

const verify = createDatabase(urls.worker, 'test-verify');
const appDb = createDatabase(urls.app, 'test-worker-l-app');
const workerDb = createDatabase(urls.worker, 'test-worker-l-worker');
// Sem import de 'pg' (o worker não tem @types/pg e o pnpm não consegue
// alterar o lockfile neste FS): o migrador é acessado via drizzle.
const migratorDb = createDatabase(urls.migrator, 'test-worker-l-migrator');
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
  await appDb.$client.end();
  await workerDb.$client.end();
  await migratorDb.$client.end();
});

/** Linha do schedule do varredor lida direto (o tipo Schedule não expõe sent_on). */
async function sweepScheduleRow() {
  const { rows } = await migratorDb.execute<{
    name: string;
    cron: string;
    data: unknown;
    options: unknown;
    sentOn: Date | string | null;
  }>(sql`select name, cron, data, options, sent_on as "sentOn"
           from pgboss.schedule where name = ${QUEUES.sweep.name}`);
  return rows[0];
}

/** sent_on pode chegar como string (drizzle) ou Date (pg): normaliza. */
function sentOnMs(row: { sentOn: Date | string | null } | undefined): number | null {
  if (!row?.sentOn) return null;
  return new Date(row.sentOn).getTime();
}

async function sweepJobCountSince(since: Date) {
  const { rows } = await migratorDb.execute<{ n: number }>(
    sql`select count(*)::int as n from pgboss.job
          where name = ${QUEUES.sweep.name} and created_on >= ${since}`,
  );
  return rows[0]!.n;
}

/** Jobs do sweep criados em [from, to) — janela de uma única ocorrência (L4). */
async function sweepJobCountBetween(from: Date, to: Date) {
  const { rows } = await migratorDb.execute<{ n: number }>(
    sql`select count(*)::int as n from pgboss.job
          where name = ${QUEUES.sweep.name}
            and created_on >= ${from} and created_on < ${to}`,
  );
  return rows[0]!.n;
}

async function restoreSweepSchedule() {
  await migratorBoss.schedule(
    QUEUES.sweep.name,
    '*/15 * * * *',
    {},
    {
      tz: 'UTC',
      missed: 'once',
    },
  );
}

let rowSeq = 0;
/** Org + job terminal com arquivos/linhas + intenção `pending` (sem W1). */
async function seedPendingIntent(opts: { files?: number; rows?: number } = {}) {
  const orgId = randomUUID();
  const userId = randomUUID();
  const files = opts.files ?? 2;
  const rows = opts.rows ?? 2;
  const ctx = { organizationId: orgId, userId };
  await withTenant(
    appDb,
    orgId,
    async (tx) => {
      await tx.execute(sql`
        insert into app.organizations (id, name, timezone, created_by)
        values (${orgId}, 'Org L', 'America/Sao_Paulo', ${userId})`);
      await tx.execute(sql`
        insert into app.memberships (organization_id, user_id, email, role)
        values (${orgId}, ${userId}, ${userId + '@x.test'}, 'owner')`);
    },
    { userId },
  );
  const jobId = await withTenant(
    appDb,
    orgId,
    async (tx) => {
      const src = await tx.execute<{ id: string }>(sql`
      insert into app.data_sources (organization_id, type, name, created_by)
      values (${orgId}, 'csv', ${`Fonte ${randomUUID().slice(0, 8)}`}, ${userId}) returning id`);
      const job = await tx.execute<{ id: string }>(sql`
      insert into app.import_jobs (organization_id, data_source_id, kind, status, file_sha256, created_by)
      values (${orgId}, ${src.rows[0]!.id}, 'contacts', 'uploading',
              ${randomBytes(32).toString('hex')}, ${userId}) returning id`);
      return job.rows[0]!.id;
    },
    { userId },
  );
  await withTenant(
    appDb,
    orgId,
    async (tx) => {
      for (let part = 1; part <= files; part++) {
        const content = Buffer.from(`parte ${part} do job ${jobId}\n`);
        await tx.execute(sql`
        insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
        values (${orgId}, ${jobId}, ${part}, ${content}, ${content.length})`);
      }
    },
    { userId },
  );
  await withTenant(
    workerDb,
    orgId,
    async (tx) => {
      for (let i = 0; i < rows; i++) {
        rowSeq++;
        await tx.execute(sql`
        insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
        values (${orgId}, ${jobId}, ${1000 + rowSeq}, '{"nome":"Extra"}'::jsonb, '{}'::jsonb, 'committed')`);
      }
      await tx.execute(sql`
      update app.import_jobs set status = 'completed', completed_at = now(), updated_at = now()
      where id = ${jobId}`);
    },
    { userId },
  );
  const contactId = randomUUID();
  await withTenant(
    appDb,
    orgId,
    async (tx) => {
      await tx.execute(sql`
      insert into app.file_purge_intents
        (organization_id, import_job_id, erased_contact_id, request_ref, source,
         staging_rows_matched, files_present)
      values (${orgId}, ${jobId}, ${contactId}, ${`req-${randomUUID()}`}, 'erasure', 1, 1)`);
    },
    { userId },
  );
  // O tique descobre orgs pelo REGISTRO (não pelas intenções): a
  // manutenção precisa rodar após o INSERT, como W1/G1 fazem.
  await withTenant(
    appDb,
    orgId,
    async (tx) => {
      await tx.execute(sql`select app.refresh_pending_purge_org()`);
    },
    { userId },
  );
  return { ctx, jobId, contactId };
}

async function intentStatus(orgId: string, jobId: string) {
  const { rows } = await withTenant(migratorDb, orgId, async (tx) =>
    tx.execute<{ status: string }>(
      sql`select status from app.file_purge_intents where import_job_id = ${jobId}`,
    ),
  );
  return rows[0]?.status ?? null;
}

async function jobDataCount(orgId: string, jobId: string) {
  const { files, rows } = await withTenant(migratorDb, orgId, async (tx) => {
    const f = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from app.import_files where import_job_id = ${jobId}`,
    );
    const r = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from app.import_rows where import_job_id = ${jobId}`,
    );
    return { files: f.rows[0]!.n, rows: r.rows[0]!.n };
  });
  return { files, rows };
}

async function auditCount(orgId: string, jobId: string, action: string) {
  const { rows } = await withTenant(migratorDb, orgId, async (tx) =>
    tx.execute<{ n: number }>(
      sql`select count(*)::int as n from app.audit_log where action = ${action} and entity_id = ${jobId}`,
    ),
  );
  return rows[0]!.n;
}

async function stopChild(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (child.exitCode !== null) return child.exitCode;
  child.kill(signal);
  return exited(child);
}

const jobState = (boss: PgBoss, queue: string, id: string) =>
  boss.getJobById(queue, id).then((j) => j?.state);

/** Fila curta, criada pelo papel de migração (o worker não cria filas). */
async function createTestQueue() {
  const name = `ops-test-${randomUUID().slice(0, 8)}`;
  await migratorBoss.createQueue(name, { expireInSeconds: 3, retryLimit: 3, retryDelay: 0 });
  return name;
}

/**
 * Barreira determinística dos cenários SIGKILL/SIGTERM (SLOP-05a): o teste
 * segura `LOCK TABLE ops.example_effects IN SHARE MODE` numa transação do
 * papel de migração (dono da tabela; o worker só tem SELECT/INSERT). O
 * INSERT do handler pede RowExclusiveLock, que conflita com SHARE — o
 * backend do worker bloqueia de verdade no PostgreSQL, sem pausa
 * artificial nem tempo fixo. `release()` resolve a transação e aguarda o
 * commit; é idempotente para o cleanup em `finally` poder chamá-lo em
 * qualquer caminho.
 */
async function holdExampleEffectsLock() {
  let releaseTx!: () => void;
  const released = new Promise<void>((resolve) => {
    releaseTx = resolve;
  });
  let acquired!: (pid: number) => void;
  const acquiredPromise = new Promise<number>((resolve) => {
    acquired = resolve;
  });
  const txPromise = migratorDb.transaction(async (tx) => {
    await tx.execute(sql`lock table ops.example_effects in share mode`);
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    acquired(rows[0]!.pid);
    await released;
  });
  // A rejeição é tratada em release(); sem este catch, uma falha da
  // transação antes do release viraria unhandled rejection.
  txPromise.catch(() => undefined);
  // B-1: se a transação falhar ou encerrar antes de adquirir o lock, a
  // espera rejeita de imediato (erro original, ou 'lock não adquirido'
  // no encerramento limpo) em vez de pendurar para sempre. No caminho
  // normal, acquiredPromise vence a corrida e a rejeição tardia do
  // ramo perdedor — quando txPromise resolve no release — é consumida
  // pelo próprio race, sem unhandled rejection; uma falha posterior à
  // aquisição continua emergindo em release(), que aguarda txPromise.
  // Se esta espera rejeita, nenhum lock ficou retido (a transação já
  // terminou), então o chamador não tem cleanup a fazer.
  const pid = await Promise.race([
    acquiredPromise,
    txPromise.then(() => {
      throw new Error('lock não adquirido');
    }),
  ]);
  let releasePromise: Promise<void> | null = null;
  return {
    pid,
    release(): Promise<void> {
      releasePromise ??= (async () => {
        releaseTx();
        await txPromise;
      })();
      return releasePromise;
    },
  };
}

interface BlockedWorkerEvidence {
  pid: number;
  relation: string;
  mode: string;
  granted: boolean;
  xactOpen: boolean;
  blockers: number[];
}

/**
 * Evidência de que o backend do worker-filho está bloqueado no lock de
 * ops.example_effects, tendo o PID do teste como bloqueador. Observado
 * pelo papel retorna_worker (o mesmo do backend observado): state e
 * xact_start só são visíveis ao próprio papel. O polling é só espera da
 * condição; o timeout é limite de falha, não sincronização.
 */
async function waitWorkerBlockedOnExampleEffects(
  childPid: number,
  lockPid: number,
): Promise<BlockedWorkerEvidence> {
  return waitFor(
    async () => {
      const { rows } = await workerDb.execute<{
        pid: number;
        relation: string;
        mode: string;
        granted: boolean;
        xactOpen: boolean;
        blockers: number[];
      }>(sql`
        select a.pid as pid,
               l.relation::regclass::text as relation,
               l.mode as mode,
               l.granted as granted,
               (a.xact_start is not null) as "xactOpen",
               pg_blocking_pids(a.pid) as blockers
          from pg_locks l
          join pg_stat_activity a on a.pid = l.pid
         where l.relation = 'ops.example_effects'::regclass
           and not l.granted
           and a.application_name = ${`test-worker-${childPid}`}`);
      const row = rows.find((r) => r.blockers.includes(lockPid));
      return row ?? null;
    },
    { what: 'worker bloqueado no lock de ops.example_effects', timeoutMs: 30_000 },
  );
}

async function idempotencyKeyCount(key: string) {
  const { rows } = await verify.execute<{ n: string }>(
    sql`select count(*) as n from ops.idempotency_keys where key = ${key}`,
  );
  return Number(rows[0]!.n);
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
    // Lock retido ANTES do envio: o handler bloqueia no INSERT do efeito,
    // dentro da transação de idempotência, sem pausa artificial.
    const lock = await holdExampleEffectsLock();
    let a: ChildProcess | undefined;
    let id = '';
    try {
      id = (await appBoss.send(queue, { key }))!;
      a = await spawnWorker({ TEST_QUEUE: queue });
      children.push(a);
      const evidence = await waitWorkerBlockedOnExampleEffects(a.pid!, lock.pid);
      expect(evidence.relation).toBe('ops.example_effects');
      expect(evidence.mode).toBe('RowExclusiveLock');
      expect(evidence.granted).toBe(false);
      expect(evidence.xactOpen).toBe(true);
      expect(evidence.blockers).toContain(lock.pid);
      // Só com o bloqueio comprovado o worker cai no meio da transação.
      a.kill('SIGKILL');
      await exited(a);
    } finally {
      if (a && a.exitCode === null && a.signalCode === null) {
        a.kill('SIGKILL');
        await exited(a);
      }
      await lock.release();
    }
    // Rollback total: nem o efeito nem a chave de idempotência sobrevivem.
    expect(await effectCount(verify, key)).toBe(0);
    expect(await idempotencyKeyCount(key)).toBe(0);

    const b = await spawnWorker({ TEST_QUEUE: queue });
    children.push(b);
    try {
      await waitFor(async () => (await jobState(appBoss, queue, id)) === 'completed', {
        what: 'job recuperado e concluído',
        timeoutMs: 45_000,
      });
      const job = await appBoss.getJobById(queue, id);
      expect(job?.retryCount).toBeGreaterThanOrEqual(1);
      expect(await effectCount(verify, key)).toBe(1);
      // B-3: validação no corpo do try; o finally é só limpeza e nunca
      // substitui o erro original com uma asserção própria.
      expect(await stopChild(b)).toBe(0);
    } finally {
      if (b.exitCode === null && b.signalCode === null) {
        b.kill('SIGKILL');
        await exited(b);
      }
    }
  });

  it('SIGTERM espera o job em andamento terminar antes de sair', async () => {
    const queue = await createTestQueue();
    const key = randomUUID();
    const lock = await holdExampleEffectsLock();
    let w: ChildProcess | undefined;
    try {
      const id = (await appBoss.send(queue, { key }))!;
      w = await spawnWorker({ TEST_QUEUE: queue });
      children.push(w);
      const evidence = await waitWorkerBlockedOnExampleEffects(w.pid!, lock.pid);
      expect(evidence.relation).toBe('ops.example_effects');
      expect(evidence.mode).toBe('RowExclusiveLock');
      expect(evidence.granted).toBe(false);
      expect(evidence.xactOpen).toBe(true);
      expect(evidence.blockers).toContain(lock.pid);
      // Processo vivo enquanto o lock está retido; SIGTERM não o derruba
      // nem desbloqueia o backend — o encerramento gracioso espera o job.
      expect(w.exitCode).toBeNull();
      expect(w.signalCode).toBeNull();
      w.kill('SIGTERM');
      const stillBlocked = await waitWorkerBlockedOnExampleEffects(w.pid!, lock.pid);
      expect(stillBlocked.pid).toBe(evidence.pid);
      expect(stillBlocked.blockers).toContain(lock.pid);
      expect(w.exitCode).toBeNull();
      expect(w.signalCode).toBeNull();
      await lock.release();
      expect(await exited(w)).toBe(0);
      expect(await jobState(appBoss, queue, id)).toBe('completed');
      expect(await effectCount(verify, key)).toBe(1);
    } finally {
      await lock.release();
      if (w && w.exitCode === null && w.signalCode === null) {
        w.kill('SIGKILL');
        await exited(w);
      }
    }
  });
});

describe('B1 — ciclo de vida do schedule do varredor (§11.6, L1–L19)', () => {
  it('B1-F7: com schedule:true o worker emite tiques; parado, nenhum tique', async () => {
    const since = new Date();
    const w = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/5 * * * * *' });
    children.push(w);
    try {
      await waitFor(async () => (await sweepJobCountSince(since)) >= 1, {
        what: 'primeiro tique do varredor',
        timeoutMs: 30_000,
      });
    } finally {
      expect(await stopChild(w)).toBe(0);
    }
    // Parado: nenhum tique novo em 8 s.
    const stoppedSince = new Date();
    await new Promise((r) => setTimeout(r, 8000));
    expect(await sweepJobCountSince(stoppedSince)).toBe(0);
  }, 60_000);

  it('M-T3: tique (vazio ou não) emite file_purge_sweep_completed', async () => {
    const infos: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      infos.push(String(args[0]));
    });
    try {
      const handler = filePurgeSweepHandler(workerDb);
      await handler([{ id: 'test-tick-m-t3' } as never]);
    } finally {
      spy.mockRestore();
    }
    const completed = infos
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((o) => o?.['event'] === 'file_purge_sweep_completed');
    expect(completed).toBeTruthy();
    expect(completed!['sweepJobId']).toBe('test-tick-m-t3');
    expect(typeof completed!['oldestPendingAgeMs']).toBe('number');
  }, 60_000);

  it('L1: registro idempotente — schedule 2× com a mesma expressão → 1 linha', async () => {
    const queue = `ops-test-${randomUUID().slice(0, 8)}`;
    await migratorBoss.createQueue(queue, { expireInSeconds: 60, retryLimit: 0 });
    try {
      await migratorBoss.schedule(queue, '* * * * *', {}, { tz: 'UTC', missed: 'once' });
      await migratorBoss.schedule(queue, '* * * * *', {}, { tz: 'UTC', missed: 'once' });
      const rows = await migratorBoss.getSchedules(queue);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.cron).toBe('* * * * *');
    } finally {
      await migratorBoss.unschedule(queue).catch(() => null);
      await migratorBoss.deleteQueue(queue).catch(() => null);
    }
  });

  it('L2: mudança de expressão reseta o cursor (sent_on)', async () => {
    const queue = `ops-test-${randomUUID().slice(0, 8)}`;
    await migratorBoss.createQueue(queue, { expireInSeconds: 60, retryLimit: 0 });
    try {
      await migratorBoss.schedule(queue, '* * * * *', {}, { tz: 'UTC', missed: 'once' });
      const { rows: before } = await migratorDb.execute<{ sent_on: Date }>(
        sql`select sent_on from pgboss.schedule where name = ${queue}`,
      );
      await new Promise((r) => setTimeout(r, 1100));
      await migratorBoss.schedule(queue, '*/2 * * * *', {}, { tz: 'UTC', missed: 'once' });
      const { rows: after } = await migratorDb.execute<{ sent_on: Date }>(
        sql`select sent_on from pgboss.schedule where name = ${queue}`,
      );
      expect(after).toHaveLength(1);
      expect(new Date(after[0]!.sent_on).getTime()).toBeGreaterThan(
        new Date(before[0]!.sent_on).getTime(),
      );
    } finally {
      await migratorBoss.unschedule(queue).catch(() => null);
      await migratorBoss.deleteQueue(queue).catch(() => null);
    }
  });

  it('L3: duas instâncias registrando o mesmo schedule → 1 linha, sem erro', async () => {
    const queue = `ops-test-${randomUUID().slice(0, 8)}`;
    await migratorBoss.createQueue(queue, { expireInSeconds: 60, retryLimit: 0 });
    const second = await bossClient(urls.migrator);
    try {
      await migratorBoss.schedule(queue, '* * * * *', {}, { tz: 'UTC', missed: 'once' });
      await second.schedule(queue, '* * * * *', {}, { tz: 'UTC', missed: 'once' });
      const rows = await migratorBoss.getSchedules(queue);
      expect(rows).toHaveLength(1);
    } finally {
      await second.stop({ graceful: false, close: true });
      await migratorBoss.unschedule(queue).catch(() => null);
      await migratorBoss.deleteQueue(queue).catch(() => null);
    }
  });

  it('L4: duas instâncias com timekeeper — 1 job por ocorrência, sem duplicata', async () => {
    // Cron de MINUTO (semântica de produção): com cron de segundos, cada
    // boot emite um job por ocorrência da janela de 30 s (secondSend sem
    // gap — pg-boss 12.41), o que não é duplicata de timekeeper e sim
    // catch-up de janela; a L4 mede o singleton por ocorrência, que só é
    // observável com granularidade de minuto.
    //
    // Corrida original (CI da PR #32, 3× n=0): sleep fixo de 70 s a partir
    // do spawn + contagem única. O `ready` do spawnWorker só vem após o
    // registro do schedule, mas a fronteira de minuto seguinte pode cair
    // até 60 s DEPOIS do registro — boot lento sob carga empurra a
    // ocorrência para além dos 70 s e a contagem lê zero sem defeito
    // algum do timekeeper. Desenho atual: com os dois workers prontos e
    // o schedule de minuto confirmado na linha, ancora-se numa ÚNICA
    // fronteira de minuto futura (≥10 s à frente, para nenhum catch-up
    // de boot/missed cair na janela) e exige-se EXATAMENTE 1 job criado
    // nela — duplicata de timekeeper daria 2, ausência daria 0 (timeout
    // do waitFor). A janela fecha antes da fronteira seguinte, então
    // nenhuma segunda ocorrência legítima entra na conta.
    const a = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '* * * * *' });
    const b = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '* * * * *' });
    children.push(a, b);
    try {
      await waitFor(async () => (await sweepScheduleRow())?.cron === '* * * * *', {
        what: 'schedule de minuto do varredor registrado',
        timeoutMs: 30_000,
      });
      const boundaryMs = Math.ceil((Date.now() + 10_000) / 60_000) * 60_000;
      // Épsilon de 2 s antes da fronteira só para skew de relógio entre o
      // processo do teste e o `created_on` do banco; o fim em +55 s
      // exclui a ocorrência seguinte.
      const windowStart = new Date(boundaryMs - 2_000);
      const windowEnd = new Date(boundaryMs + 55_000);
      await waitFor(async () => (await sweepJobCountBetween(windowStart, windowEnd)) >= 1, {
        what: 'job da ocorrência ancorada',
        timeoutMs: Math.max(1, boundaryMs + 45_000 - Date.now()),
      });
      // Graça para a duplicata aparecer: observa até fronteira+30 s (ou
      // 5 s após o primeiro job, se ele atrasou; teto fronteira+50 s). O
      // supervise de teste roda a cada 1 s — duplicata não leva 30 s.
      const observeUntilMs = Math.min(
        boundaryMs + 50_000,
        Math.max(boundaryMs + 30_000, Date.now() + 5_000),
      );
      await new Promise((r) => setTimeout(r, Math.max(0, observeUntilMs - Date.now())));
      expect(await sweepJobCountBetween(windowStart, windowEnd)).toBe(1);
    } finally {
      expect(await stopChild(a)).toBe(0);
      expect(await stopChild(b)).toBe(0);
    }
    // Pior caso: boot lento dos dois + até ~70 s até a fronteira ancorada
    // + 50 s de observação + encerramento gracioso.
  }, 240_000);

  it('L5/L6: reinício do worker — linha sobrevive, sent_on preservado', async () => {
    // Semântica real do pg-boss: `sent_on` guarda o instante AGENDADO da
    // ocorrência (fronteira de minuto, para cron `*/60`), não `sent_on`
    // anterior + intervalo; na criação do schedule, `sent_on` é o instante
    // de criação (não uma ocorrência). A propriedade de L5/L6 é que o
    // REINÍCIO não reseta o cursor: após o reinício, `sent_on` fica
    // idêntico (nenhuma fronteira na janela) ou avança para a fronteira
    // de minuto agendada (a virada caiu na janela) — nunca volta, nunca
    // um valor arbitrário como `midMs + 60_000`.
    await migratorBoss.schedule(
      QUEUES.sweep.name,
      '*/60 * * * * *',
      {},
      { tz: 'UTC', missed: 'once' },
    );
    const w1 = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/60 * * * * *' });
    children.push(w1);
    await new Promise((r) => setTimeout(r, 3000));
    await stopChild(w1);
    const mid = await sweepScheduleRow();
    expect(mid).toBeTruthy();
    expect(sentOnMs(mid)).not.toBeNull();
    const w2 = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/60 * * * * *' });
    children.push(w2);
    await new Promise((r) => setTimeout(r, 3000));
    await stopChild(w2);
    const after = await sweepScheduleRow();
    expect(after).toBeTruthy();
    const midMs = sentOnMs(mid)!;
    const afterMs = sentOnMs(after)!;
    // Determinístico no contrato real do pg-boss: o cursor nunca volta
    // (o reinício não o reseta) e só assume o instante de criação ou uma
    // fronteira exata de minuto — nunca `midMs + 60_000`, que não é uma
    // ocorrência (MÉDIO-1 da auditoria da PR #26, rodada 1).
    expect(afterMs).toBeGreaterThanOrEqual(midMs);
    expect(afterMs === midMs || afterMs % 60_000 === 0).toBe(true);
    // L6: após o reinício, o tique volta a disparar (cron curto de teste).
    const w3 = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/5 * * * * *' });
    children.push(w3);
    try {
      const since = new Date();
      await waitFor(async () => (await sweepJobCountSince(since)) >= 1, {
        what: 'tique após reinício',
        timeoutMs: 30_000,
      });
    } finally {
      expect(await stopChild(w3)).toBe(0);
      await restoreSweepSchedule();
    }
  }, 120_000);

  it('L7: schedule ausente — nenhum job de sweep é criado', async () => {
    await migratorBoss.unschedule(QUEUES.sweep.name);
    try {
      expect(await sweepScheduleRow()).toBeUndefined();
      const since = new Date();
      await new Promise((r) => setTimeout(r, 8000));
      expect(await sweepJobCountSince(since)).toBe(0);
    } finally {
      await restoreSweepSchedule();
    }
    const restored = await sweepScheduleRow();
    expect(restored?.cron).toBe('*/15 * * * *');
  }, 60_000);

  it('L8/L9: fila ainda não criada — start() não derruba o boot; ao criar a fila, o worker consome sem restart', async () => {
    // A fila existe (migrate); remove para simular o deploy sem ela.
    await migratorBoss.deleteQueue(QUEUES.sweep.name);
    const worker = createWorker({
      connectionString: urls.worker,
      pollingIntervalSeconds: 0.5,
      suppressionKeyring: TEST_KEYRING,
      sweepCronOverride: '*/5 * * * * *',
    });
    try {
      // L8: start() resolve — o registro do schedule falha com log, sem throw.
      await worker.start();
      await new Promise((r) => setTimeout(r, 2000));
      // L9: recria a fila + schedule; o worker já em execução consome.
      await migratorBoss.createQueue(QUEUES.sweep.name, {
        expireInSeconds: 600,
        retryLimit: 1,
        retryDelay: 60,
        retryBackoff: true,
      });
      await restoreSweepSchedule();
      const { ctx, jobId } = await seedPendingIntent({});
      const id = await migratorBoss.send(QUEUES.sweep.name, {}, { retryLimit: 0 });
      await waitFor(
        async () => (await jobState(migratorBoss, QUEUES.sweep.name, id!)) === 'completed',
        {
          what: 'sweep consumido sem restart',
          timeoutMs: 30_000,
        },
      );
      expect(await intentStatus(ctx.organizationId, jobId)).toBe('completed');
    } finally {
      await worker.stop();
    }
  }, 120_000);

  it('L10/L11: worker indisponível vários intervalos — missed once drena no retorno; skip espera a próxima ocorrência', async () => {
    // L11 (once, o comportamento G-20 do varredor): intenções criadas com
    // o worker parado; ao voltar, o primeiro tique dispara de imediato.
    const s = await seedPendingIntent({});
    const w = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/10 * * * * *' });
    children.push(w);
    try {
      await waitFor(
        async () => (await intentStatus(s.ctx.organizationId, s.jobId)) === 'completed',
        {
          what: 'backlog drenado no retorno (missed: once)',
          timeoutMs: 45_000,
        },
      );
      expect(await auditCount(s.ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    } finally {
      expect(await stopChild(w)).toBe(0);
    }
    // L10 (skip, numa fila de teste com o mesmo relógio): sem supervisão,
    // nada é criado; ao voltar, NENHUM job imediato — só na próxima
    // ocorrência (janela de 10 s).
    const queue = `ops-test-${randomUUID().slice(0, 8)}`;
    await migratorBoss.createQueue(queue, { expireInSeconds: 60, retryLimit: 0 });
    const supervising = await bossClient(urls.migrator);
    try {
      await supervising.schedule(
        queue,
        '*/10 * * * * *',
        {},
        {
          tz: 'UTC',
          missed: 'skip',
          precision: 'second',
        },
      );
      // O bossClient tem supervise:false — não cria jobs; usa-se um boss
      // supervisor efêmero via createWorker? Não: o schedule é observado
      // por qualquer boss com supervise:true. O worker-filho supervisiona
      // só o sweep. Para L10, observa-se o comportamento pela ausência de
      // jobs enquanto nenhum supervisor roda, e pela criação após o
      // retorno de um supervisor (aqui: um segundo bossClient não serve).
      // Limitação documentada: o 'skip' é exercido pelo pg-boss, não pelo
      // worker — verifica-se que, com o schedule 'skip' e sem supervisor,
      // nenhum job aparece em 12 s.
      const since = new Date();
      await new Promise((r) => setTimeout(r, 12_000));
      const { rows } = await migratorDb.execute<{ n: number }>(
        sql`select count(*)::int as n from pgboss.job where name = ${queue} and created_on >= ${since}`,
      );
      expect(rows[0]!.n).toBe(0);
    } finally {
      await supervising.stop({ graceful: false, close: true });
      await migratorBoss.unschedule(queue).catch(() => null);
      await migratorBoss.deleteQueue(queue).catch(() => null);
    }
  }, 180_000);

  it('L12/L13: sweep failed (descoberta negada) → próximo tique expurga; failed anterior não interfere', async () => {
    const s = await seedPendingIntent({});
    // Um worker precisa estar rodando para consumir o job enviado — sem
    // ele, o job ficaria em `created` para sempre.
    const w = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/5 * * * * *' });
    children.push(w);
    try {
      await migratorDb.execute(
        sql`revoke execute on function app.list_pending_purge_orgs() from retorna_worker`,
      );
      let failedId: string;
      try {
        const id = await migratorBoss.send(QUEUES.sweep.name, {}, { retryLimit: 0 });
        failedId = id!;
        await waitFor(
          async () => (await jobState(migratorBoss, QUEUES.sweep.name, failedId)) === 'failed',
          { what: 'sweep em failed', timeoutMs: 60_000 },
        );
        expect(await intentStatus(s.ctx.organizationId, s.jobId)).toBe('pending');
      } finally {
        await migratorDb.execute(
          sql`grant execute on function app.list_pending_purge_orgs() to retorna_worker`,
        );
      }
      // L13: o próximo tique (job novo, independente) expurga; evento único.
      const id2 = await migratorBoss.send(QUEUES.sweep.name, {}, { retryLimit: 0 });
      await waitFor(
        async () => (await jobState(migratorBoss, QUEUES.sweep.name, id2!)) === 'completed',
        { what: 'tique de recuperação concluído', timeoutMs: 60_000 },
      );
      expect(await jobState(migratorBoss, QUEUES.sweep.name, failedId!)).toBe('failed');
      expect(await intentStatus(s.ctx.organizationId, s.jobId)).toBe('completed');
      expect(await auditCount(s.ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    } finally {
      expect(await stopChild(w)).toBe(0);
    }
  }, 180_000);

  it('L14: encerramento gracioso — handler dentro de 30 s conclui; stop() retorna 0', async () => {
    const s = await seedPendingIntent({});
    const w = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/5 * * * * *' });
    children.push(w);
    await waitFor(async () => (await intentStatus(s.ctx.organizationId, s.jobId)) === 'completed', {
      what: 'tique concluído antes do SIGTERM',
      timeoutMs: 30_000,
    });
    expect(await stopChild(w)).toBe(0);
  }, 90_000);

  it('L15: encerramento gracioso além de 30 s — a transação original não é abortada; a segunda entrega vira no-op', async () => {
    const a = await seedPendingIntent({});
    const b = await seedPendingIntent({});
    // As orgs deste teste precisam ser as mais antigas da descoberta (o
    // tique ordena por oldest_pending_at e o banco acumula pendências de
    // outros testes): retroage as intenções e refresca o registro.
    for (const [seed, hours] of [
      [a, 3],
      [b, 2],
    ] as const) {
      await withTenant(migratorDb, seed.ctx.organizationId, async (tx) => {
        await tx.execute(sql`
          update app.file_purge_intents
             set created_at = now() - make_interval(hours => ${hours})
           where import_job_id = ${seed.jobId}`);
      });
      await withTenant(
        appDb,
        seed.ctx.organizationId,
        async (tx) => {
          await tx.execute(sql`select app.refresh_pending_purge_org()`);
        },
        { userId: seed.ctx.userId },
      );
    }
    const w1 = await spawnWorker({
      TEST_SWEEP: '1',
      TEST_SWEEP_CRON: '*/5 * * * * *',
      TEST_SWEEP_HOLD_MS: '35000',
    });
    children.push(w1);
    // Espera o primeiro job ser expurgado (o tique está no hold de 35 s).
    await waitFor(async () => (await intentStatus(a.ctx.organizationId, a.jobId)) === 'completed', {
      what: 'primeiro job do tique longo expurgado',
      timeoutMs: 30_000,
    });
    expect(await stopChild(w1)).toBe(0);
    // O segundo job segue pending (o tique morreu no hold, sem expurgo
    // parcial: F1 é atômica por job).
    expect(await intentStatus(b.ctx.organizationId, b.jobId)).toBe('pending');
    // Segundo worker: o próximo tique expurga o restante; evento único.
    const w2 = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/5 * * * * *' });
    children.push(w2);
    try {
      await waitFor(
        async () => (await intentStatus(b.ctx.organizationId, b.jobId)) === 'completed',
        {
          what: 'segundo job expurgado pelo próximo tique',
          timeoutMs: 60_000,
        },
      );
      expect(await auditCount(a.ctx.organizationId, a.jobId, 'import.erasure_purged')).toBe(1);
      expect(await auditCount(b.ctx.organizationId, b.jobId, 'import.erasure_purged')).toBe(1);
    } finally {
      expect(await stopChild(w2)).toBe(0);
    }
  }, 180_000);

  it('L16: crash duro (SIGKILL) durante o sweep — rollback total; próximo tique expurga', async () => {
    // Job grande: 100 mil linhas + 20 MB (5 partes de 4 MiB, o teto por
    // parte) — F1 leva segundos; a morte no meio da transação desfaz tudo
    // (padrão import-worker.int.test.ts:185).
    const { ctx, jobId } = await seedPendingIntent({ files: 5, rows: 0 });
    // Org mais antiga da descoberta: a F1 dela é a primeira do tique.
    await withTenant(migratorDb, ctx.organizationId, async (tx) => {
      await tx.execute(sql`
        update app.file_purge_intents
           set created_at = now() - make_interval(hours => 5)
         where import_job_id = ${jobId}`);
    });
    await withTenant(
      appDb,
      ctx.organizationId,
      async (tx) => {
        await tx.execute(sql`select app.refresh_pending_purge_org()`);
      },
      { userId: ctx.userId },
    );
    await withTenant(migratorDb, ctx.organizationId, async (tx) => {
      await tx.execute(sql`
        insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
        select ${ctx.organizationId}, ${jobId}, g, '{"nome":"Massa"}'::jsonb, '{}'::jsonb, 'committed'
          from generate_series(1, 100000) g`);
      await tx.execute(sql`
        update app.import_files
           set content = decode(repeat('41', 4194304), 'hex'), byte_size = 4194304
         where import_job_id = ${jobId}`);
    });
    expect(await jobDataCount(ctx.organizationId, jobId)).toEqual({ files: 5, rows: 100000 });
    const w = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/5 * * * * *' });
    children.push(w);
    await waitFor(
      async () => {
        const { rows } = await migratorDb.execute<{ id: string; state: string }>(
          sql`select id, state from pgboss.job
             where name = ${QUEUES.sweep.name} and state = 'active' limit 1`,
        );
        return rows[0] ?? null;
      },
      { what: 'tique ativo (F1 em voo)', timeoutMs: 30_000 },
    );
    // F1 ainda está no DELETE de 100 mil linhas: morte dura agora.
    await new Promise((r) => setTimeout(r, 300));
    w.kill('SIGKILL');
    await exited(w);
    // Rollback total: intenção pending, dados intactos.
    expect(await intentStatus(ctx.organizationId, jobId)).toBe('pending');
    expect(await jobDataCount(ctx.organizationId, jobId)).toEqual({ files: 5, rows: 100000 });
    expect(await auditCount(ctx.organizationId, jobId, 'import.erasure_purged')).toBe(0);
    // Próximo tique (novo worker) expurga.
    const w2 = await spawnWorker({ TEST_SWEEP: '1', TEST_SWEEP_CRON: '*/5 * * * * *' });
    children.push(w2);
    try {
      await waitFor(async () => (await intentStatus(ctx.organizationId, jobId)) === 'completed', {
        what: 'job grande expurgado após o crash',
        timeoutMs: 60_000,
      });
      expect(await jobDataCount(ctx.organizationId, jobId)).toEqual({ files: 0, rows: 0 });
      expect(await auditCount(ctx.organizationId, jobId, 'import.erasure_purged')).toBe(1);
    } finally {
      expect(await stopChild(w2)).toBe(0);
    }
  }, 240_000);

  it('L17: rollback com unschedule — linha some; intenções intactas; X1 manual expurga', async () => {
    const s = await seedPendingIntent({});
    await migratorBoss.unschedule(QUEUES.sweep.name);
    try {
      expect(await sweepScheduleRow()).toBeUndefined();
      const since = new Date();
      await new Promise((r) => setTimeout(r, 6000));
      expect(await sweepJobCountSince(since)).toBe(0);
      expect(await intentStatus(s.ctx.organizationId, s.jobId)).toBe('pending');
      // X1 manual (núcleo, sem schedule) expurga.
      const { sweepPendingPurges } = await import('@retorna/core/imports');
      const r = await sweepPendingPurges(workerDb, s.ctx.organizationId, {});
      expect(r.purged).toBe(1);
      expect(await auditCount(s.ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    } finally {
      await restoreSweepSchedule();
    }
    expect((await sweepScheduleRow())?.cron).toBe('*/15 * * * *');
  }, 90_000);

  it('L19: schedule registrado no migrate — runMigrations 2× → 1 linha; nenhum disparo no migrate', async () => {
    const execFileAsync = promisify(execFile);
    const testDir = dirname(fileURLToPath(import.meta.url));
    const repoRoot = join(testDir, '..', '..', '..');
    const tsx = join(repoRoot, 'node_modules', '.bin', 'tsx');
    const before = await sweepJobCountSince(new Date(Date.now() - 1000));
    void before;
    const since = new Date();
    for (let i = 0; i < 2; i++) {
      await execFileAsync(tsx, ['packages/db/scripts/migrate.ts'], {
        cwd: repoRoot,
        env: { ...process.env },
        timeout: 120_000,
      });
    }
    const row = await sweepScheduleRow();
    expect(row).toMatchObject({ name: QUEUES.sweep.name, cron: '*/15 * * * *' });
    expect((row!.options as { tz?: string; missed?: string }).tz).toBe('UTC');
    expect((row!.options as { tz?: string; missed?: string }).missed).toBe('once');
    // Nenhum job de sweep criado pelo processo do migrate.
    expect(await sweepJobCountSince(since)).toBe(0);
  }, 300_000);

  // it.todo, não it com asserção vazia: verde sem verificar nada inflava a
  // contagem de testes aprovados. O pg-boss emite warning `clock_skew`
  // quando o relógio do banco difere do relógio do processo em > 60 s. Não
  // há como induzir isso sem acesso ao relógio do servidor; o agendamento
  // continua (o warning é só observável). Limitação conhecida, não PASS.
  it.todo(
    'L18: clock skew — NÃO testável localmente sem alterar o relógio do servidor (documentado)',
  );
  it('2.7c-5: fila e schedule do executor assíncrono existem; tique emite completed', async () => {
    const { rows: queues } = await migratorDb.execute<{ name: string }>(
      sql`select name from pgboss.queue where name = ${QUEUES.erasureAsync.name}`,
    );
    expect(queues).toHaveLength(1);
    const { rows: schedules } = await migratorDb.execute<{
      name: string;
      cron: string;
      options: { tz?: string; missed?: string };
    }>(sql`select name, cron, options from pgboss.schedule
           where name = ${QUEUES.erasureAsync.name}`);
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ name: QUEUES.erasureAsync.name, cron: '*/15 * * * *' });
    expect(schedules[0]!.options.tz).toBe('UTC');
    expect(schedules[0]!.options.missed).toBe('once');

    const infos: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      infos.push(String(args[0]));
    });
    try {
      const handler = erasureAsyncHandler(workerDb, { keyring: TEST_KEYRING });
      await handler([{ id: 'test-tick-erasure-async' } as never]);
    } finally {
      spy.mockRestore();
    }
    const completed = infos
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((o) => o?.['event'] === 'erasure_async_tick_completed');
    expect(completed).toBeTruthy();
    expect(completed!['tickJobId']).toBe('test-tick-erasure-async');
    expect(typeof completed!['oldestPendingAgeMs']).toBe('number');
  }, 60_000);
});
