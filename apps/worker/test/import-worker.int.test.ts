import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { PgBoss } from 'pg-boss';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@retorna/core/jobs';
import { TEST_DECLARATION_TEXT_VERSION } from '@retorna/config';
import { createDatabase, withTenant } from '@retorna/db';
import { createOrganization, type AuthenticatedUser } from '@retorna/core/tenancy';
import {
  appendPart,
  createImport,
  declareImport,
  finalizeImport,
  type ImportPublisher,
  type MemberCtx,
} from '@retorna/core/imports';
import { createWorker } from '../src/worker';
import { bossClient, exited, spawnWorker, urls, waitFor } from './helpers';
import { TEST_HMAC_CURRENT_VERSION, TEST_HMAC_KEYS, TEST_KEYRING } from './helpers';

// O worker-filho (run-worker.ts) espelha o main.ts e falha sem keyring.
process.env['SUPPRESSION_HMAC_KEYS'] ??= TEST_HMAC_KEYS;
process.env['SUPPRESSION_HMAC_CURRENT_VERSION'] ??= TEST_HMAC_CURRENT_VERSION;

/**
 * PR 2.5c no nível do worker: entrega real pelo pg-boss, reentrega após
 * remoção da mensagem e recuperação após SIGKILL no meio da transação de
 * consolidação (§12.14, critério 6). A fila `retorna-import` e os papéis são
 * os reais, criados pelas migrations.
 */
const webDb = createDatabase(urls.app, 'test-import-worker-web');
const verify = createDatabase(urls.worker, 'test-import-worker-verify');
let appBoss: PgBoss;
let migratorBoss: PgBoss;
const children: ChildProcess[] = [];

const publisher: ImportPublisher = {
  send: (name, data, options) => appBoss.send(name, data, options),
  getJobById: async (id) => {
    const { rows } = await webDb.execute<{
      id: string;
      name: string;
      state: string;
      data: unknown;
    }>(sql`select id, name, state, data from pgboss.job where id = ${id}`);
    return rows[0];
  },
};

const COLUMN_MAP = {
  version: 1,
  fields: { external_id: 'id', full_name: 'nome', email: 'email' },
  columns: { id: 'standard', nome: 'standard', email: 'standard' },
  options: { universeDefault: 'lead' },
} as const;

async function queuedJob(csv: Buffer): Promise<{ orgId: string; jobId: string }> {
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `${randomUUID()}@x.test`,
  };
  const { organizationId } = await createOrganization(
    webDb,
    user,
    { name: `Org ${randomUUID().slice(0, 8)}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  const ctx: MemberCtx = { organizationId, userId: user.id };
  const { jobId } = await createImport(webDb, ctx, {
    kind: 'contacts',
    sourceName: 'Fonte worker',
  });
  await appendPart(webDb, ctx, jobId, 1, new Uint8Array(csv));
  await finalizeImport(webDb, ctx, jobId);
  await declareImport(
    webDb,
    publisher,
    ctx,
    jobId,
    {
      declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version,
      columnMap: COLUMN_MAP,
    },
    [TEST_DECLARATION_TEXT_VERSION],
  );
  return { orgId: organizationId, jobId };
}

async function importJobStatus(orgId: string, jobId: string): Promise<string | undefined> {
  return withTenant(verify, orgId, async (tx) => {
    const { rows } = await tx.execute<{ status: string }>(
      sql`select status from app.import_jobs where id = ${jobId}`,
    );
    return rows[0]?.status;
  });
}

async function contactCount(orgId: string): Promise<number> {
  return withTenant(verify, orgId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from app.contacts`,
    );
    return rows[0]!.n;
  });
}

/**
 * SLOP-04d-1: prova via pg_locks que o backend do worker-filho
 * (application_name test-worker-<pid>) está AGUARDANDO (granted=false) o
 * mesmo advisory lock concedido ao detentor — sincronização determinística
 * no lugar do sleep artificial, como no teste B2 de
 * import-consolidation.int.test.ts. Retorna o backend aguardando, com a
 * transação aberta (xact_start não nulo).
 */
async function waitingWorkerBackend(
  appName: string,
  holderPid: number,
): Promise<{ pid: number; application_name: string; xact_start: string } | undefined> {
  const { rows } = await verify.execute<{
    pid: number;
    application_name: string;
    xact_start: string;
  }>(sql`
    select l.pid, a.application_name, a.xact_start::text as xact_start
    from pg_locks l
    join pg_stat_activity a on a.pid = l.pid
    where l.locktype = 'advisory' and not l.granted
      and a.application_name = ${appName} and a.xact_start is not null
      and exists (
        select 1 from pg_locks h
        where h.locktype = 'advisory' and h.granted and h.pid = ${holderPid}
          and h.classid = l.classid and h.objid = l.objid and h.objsubid = l.objsubid
      )`);
  return rows[0];
}

beforeAll(async () => {
  appBoss = await bossClient(urls.app);
  migratorBoss = await bossClient(urls.migrator);
});

afterAll(async () => {
  children.forEach((c) => c.exitCode === null && c.kill('SIGKILL'));
  await appBoss.stop({ graceful: false, close: true });
  await migratorBoss.stop({ graceful: false, close: true });
  await webDb.$client.end();
  await verify.$client.end();
});

describe('worker de importação (PR 2.5c)', () => {
  it('entrega real pela fila: job conclui e efeitos aparecem uma única vez', async () => {
    const csv = Buffer.from('id;nome;email\nc1;Ana;ana@exemplo.test\nc2;Beto;beto@exemplo.test\n');
    const { orgId, jobId } = await queuedJob(csv);
    const worker = createWorker({
      connectionString: urls.worker,
      pollingIntervalSeconds: 0.5,
      suppressionKeyring: TEST_KEYRING,
    });
    await worker.start();
    try {
      await waitFor(async () => (await importJobStatus(orgId, jobId)) === 'completed', {
        what: 'importação concluída',
        timeoutMs: 30_000,
      });
      expect(await contactCount(orgId)).toBe(2);
      const msg = await appBoss.getJobById(QUEUES.import.name, jobId);
      expect(msg?.state).toBe('completed');
    } finally {
      await worker.stop();
    }
  });

  it('reentrega após remoção da mensagem original: chave persistida impede duplicar', async () => {
    const csv = Buffer.from('id;nome;email\nc1;Ana;ana@exemplo.test\n');
    const { orgId, jobId } = await queuedJob(csv);
    const worker = createWorker({
      connectionString: urls.worker,
      pollingIntervalSeconds: 0.5,
      suppressionKeyring: TEST_KEYRING,
    });
    await worker.start();
    try {
      await waitFor(async () => (await importJobStatus(orgId, jobId)) === 'completed', {
        what: 'importação concluída',
        timeoutMs: 30_000,
      });
      expect(await contactCount(orgId)).toBe(1);

      // A mensagem some (retenção do pg-boss) e o job é reapresentado como
      // queued: a reentrega encontra a chave de idempotência e não repete
      // efeito algum — a mensagem é confirmada normalmente.
      await verify.execute(sql`delete from pgboss.job where id = ${jobId}`);
      await withTenant(verify, orgId, async (tx) => {
        await tx.execute(
          sql`update app.import_jobs set status = 'queued', completed_at = null where id = ${jobId}`,
        );
      });
      const resent = await appBoss.send(
        QUEUES.import.name,
        { importJobId: jobId, organizationId: orgId },
        { id: jobId },
      );
      expect(resent).toBe(jobId);
      await waitFor(
        async () => (await appBoss.getJobById(QUEUES.import.name, jobId))?.state === 'completed',
        { what: 'reentrega confirmada', timeoutMs: 30_000 },
      );
      expect(await contactCount(orgId)).toBe(1);
    } finally {
      await worker.stop();
    }
  });

  it('SIGKILL no meio da consolidação: rollback pela morte do processo e reentrega sem duplicar', async () => {
    const csv = Buffer.from(
      'id;nome;email\nc1;Ana;ana@exemplo.test\nc2;Beto;beto@exemplo.test\nc3;Cris;cris@exemplo.test\n',
    );
    const { orgId, jobId } = await queuedJob(csv);
    // SLOP-04d-1: em vez do sleep artificial, o teste segura o advisory
    // lock de identidade da primeira chave (email:ana, a primeira na ordem
    // fixa de aquisição) ANTES de subir o worker — a consolidação abre a
    // transação, transiciona o job e bloqueia aguardando esse lock.
    const holderDb = createDatabase(urls.migrator, 'test-import-hold-lock');
    const holder = await holderDb.$client.connect();
    let child: ChildProcess | undefined;
    try {
      await holder.query('begin');
      await holder.query(`select pg_advisory_xact_lock(hashtext('import:email:ana@exemplo.test'))`);
      const holderPid = (await holder.query('select pg_backend_pid() as pid')).rows[0]
        .pid as number;
      child = await spawnWorker({
        DATABASE_URL_WORKER: urls.worker,
        SUPPRESSION_HMAC_KEYS: TEST_HMAC_KEYS,
        SUPPRESSION_HMAC_CURRENT_VERSION: TEST_HMAC_CURRENT_VERSION,
      });
      children.push(child);
      // Prova determinística: o backend do worker aguarda o lock detido
      // aqui, com a transação de consolidação aberta — só então SIGKILL.
      const waiting = await waitFor(
        () => waitingWorkerBackend(`test-worker-${child!.pid}`, holderPid),
        { what: 'backend do worker aguardando o advisory lock', timeoutMs: 30_000 },
      );
      expect(waiting.pid).not.toBe(holderPid);
      expect(waiting.application_name).toBe(`test-worker-${child.pid}`);
      expect(waiting.xact_start).toBeTruthy();
      expect((await appBoss.getJobById(QUEUES.import.name, jobId))?.state).toBe('active');
      child.kill('SIGKILL');
      await exited(child);
    } finally {
      // O lock só é liberado após o encerramento do worker, inclusive se
      // alguma asserção acima falhar.
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited(child);
      }
      await holder.query('rollback').catch(() => undefined);
      holder.release();
      await holderDb.$client.end();
    }

    // A morte do processo desfaz a transação: nada foi confirmado.
    await waitFor(async () => (await importJobStatus(orgId, jobId)) === 'queued', {
      what: 'job de volta a queued após a queda',
      timeoutMs: 30_000,
    });
    expect(await contactCount(orgId)).toBe(0);
    const key = await verify.execute(
      sql`select 1 from ops.idempotency_keys where scope = 'retorna-import' and key = ${jobId}`,
    );
    expect(key.rows).toHaveLength(0);

    // A expiração do pg-boss devolveria a mensagem à fila; aqui a transição
    // equivalente é feita diretamente para não esperar a expiração (15 min).
    await verify.execute(
      sql`update pgboss.job set state = 'created', started_on = null, retry_count = 1
          where id = ${jobId}`,
    );
    const worker = createWorker({
      connectionString: urls.worker,
      pollingIntervalSeconds: 0.5,
      suppressionKeyring: TEST_KEYRING,
    });
    await worker.start();
    try {
      await waitFor(async () => (await importJobStatus(orgId, jobId)) === 'completed', {
        what: 'importação concluída após a reentrega',
        timeoutMs: 30_000,
      });
      expect(await contactCount(orgId)).toBe(3);
    } finally {
      await worker.stop();
    }
  });
});
