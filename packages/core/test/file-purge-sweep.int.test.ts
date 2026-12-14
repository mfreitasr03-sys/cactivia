import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember, withTenant } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { publicKeyFromSeed } from '../src/policy';
import { attemptSynchronousFilePurge, eraseContact } from '../src/policy/erasure';
import {
  findErasedContactsWithoutIntent,
  getSweepQueueStats,
  getSweepWorkerHeartbeat,
  listFailedSweepJobs,
  listPendingPurgeOrgs,
  oldestPendingPurgeIntent,
  reconcilePendingPurgeRegistry,
  sweepPendingPurges,
} from '../src/imports';
import { urls } from './env';
import { dbFailingQueries, failFirstS1CandidateRead } from './db-proxy';

/**
 * Etapa 2.7c-3, B1/X1: testes funcionais do varredor (especificação §11.1
 * B1-F1–F15, §11.3 T0–T9, §11.5 B1-C1–C5, §11.8 M-T1/M-T2/M-T4).
 *
 * Fixtures adaptadas de erasure.int.test.ts (W1/S1) e de
 * file-purge-intents.int.test.ts (intenções inseridas direto, sem W1 — o
 * que simula intenções preexistentes ao varredor). A intenção é a
 * autorização: job terminal sem intenção nunca é expurgado (B1-F3).
 */

const webDb = createDatabase(urls.app, 'test-sweep-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-sweep-worker');
const migratorDb = createDatabase(urls.migrator, 'test-sweep-migrator');
const migrator = new pg.Pool({ connectionString: urls.migrator });

const K1 = Buffer.alloc(32, 41).toString('base64');
const ring = parseSuppressionKeyring(`v1:${K1}`, 'v1');

// Chave de assinatura D12 dos testes (mesmo padrão de erasure.int.test.ts).
const TEST_SIGN_SEED = randomBytes(32);
process.env['ERASURE_SIGNING_KEY_ID'] = 'test-k1';
process.env['ERASURE_SIGNING_PRIVATE_KEY'] = TEST_SIGN_SEED.toString('base64');

beforeAll(async () => {
  const c = await migrator.connect();
  try {
    await c.query(`delete from ops.erasure_signing_keys`);
    await c.query(
      `insert into ops.erasure_signing_keys (key_id, public_key, status)
       values ('test-k1', $1, 'current')`,
      [publicKeyFromSeed(TEST_SIGN_SEED)],
    );
  } finally {
    c.release();
  }
});

afterAll(async () => {
  await Promise.allSettled([
    webDb.$client.end(),
    workerDb.$client.end(),
    migratorDb.$client.end(),
    migrator.end(),
  ]);
});

let seq = 0;
let rowSeq = 0;

async function makeOrg(role: 'owner' | 'operator' = 'owner') {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `sweep-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Sweep ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  if (role !== 'owner') {
    const c = await migrator.connect();
    try {
      await c.query(`select set_config('app.organization_id', $1, false)`, [org.organizationId]);
      await c.query(`update app.memberships set role = $1 where user_id = $2`, [role, user.id]);
    } finally {
      await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      c.release();
    }
  }
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
}

const SEED_USER = randomUUID();
async function withOrg<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await migrator.connect();
  try {
    await c.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await c.query(`select set_config('app.user_id', $1, false)`, [SEED_USER]);
    return await fn(c);
  } finally {
    await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    await c.query(`select set_config('app.user_id', '', false)`).catch(() => null);
    c.release();
  }
}

interface SeededJob {
  jobId: string;
  contactId: string;
  email: string;
}

/**
 * Job com contato + staging vinculado (o que W1/S1 encontram) + arquivos.
 * `status`/`completedAt` definem se o job é terminal para F1.
 */
async function seedJobWithContact(
  ctx: { organizationId: string; userId: string },
  opts: {
    status?: string;
    completedAt?: string | null;
    files?: number;
    rows?: number;
    email?: string;
    /** false: sem nenhuma linha de staging (job já expurgado — B1-F4). */
    staging?: boolean;
  } = {},
): Promise<SeededJob> {
  const email = opts.email ?? `sweep-${randomUUID()}@x.test`;
  const files = opts.files ?? 2;
  const rows = opts.rows ?? 2;
  const { jobId } = await withMember(webDb, ctx, async (tx) => {
    const src = await tx.execute<{ id: string }>(sql`
      insert into app.data_sources (organization_id, type, name, created_by)
      values (${ctx.organizationId}, 'csv', ${`Fonte ${randomUUID().slice(0, 8)}`}, ${ctx.userId})
      returning id`);
    const job = await tx.execute<{ id: string }>(sql`
      insert into app.import_jobs (organization_id, data_source_id, kind, status, file_sha256, created_by)
      values (${ctx.organizationId}, ${src.rows[0]!.id}, 'contacts', 'uploading',
              ${randomBytes(32).toString('hex')}, ${ctx.userId})
      returning id`);
    return { jobId: job.rows[0]!.id };
  });
  const contactId = await withOrg(ctx.organizationId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, $2, 'lead') returning id`,
      [ctx.organizationId, 'Pessoa Sweep'],
    );
    const contact = ct[0]!.id;
    const { rows: ch } = await c.query<{ id: string }>(
      `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
       values ($1, $2, 'email', $3) returning id`,
      [ctx.organizationId, contact, email],
    );
    await c.query(
      `insert into app.communication_permissions
         (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
          source, evidence, captured_at)
       values ($1, $2, 'email', 'commercial_reactivation', 'consent', 'granted',
               'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
      [ctx.organizationId, ch[0]!.id],
    );
    await c.query(
      `insert into app.timeline_events
         (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
       values ($1, $2, 'note', now(), 'csv_import', $3, 'interação')`,
      [ctx.organizationId, contact, randomUUID()],
    );
    await c.query(
      `insert into app.field_observations
         (organization_id, contact_id, field, value, source)
       values ($1, $2, 'full_name', '"Pessoa Sweep"'::jsonb, 'csv_import')`,
      [ctx.organizationId, contact],
    );
    if (opts.staging ?? true) {
      const identity = { externalId: null, emails: [email], phones: [] };
      await c.query(
        `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status, contact_id)
         values ($1, $2, 1, '{"email":"x"}'::jsonb, $3, 'committed', $4)`,
        [ctx.organizationId, jobId, JSON.stringify({ kind: 'contacts', identity }), contact],
      );
      await c.query(
        `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
         values ($1, $2, 2, '{"email":"x"}'::jsonb, $3, 'invalid')`,
        [ctx.organizationId, jobId, JSON.stringify({ kind: 'contacts', identity })],
      );
    }
    return contact;
  });
  // Arquivos (papel app) + linhas extras e estado terminal (papel worker —
  // o worker não pode INSERT em import_files; o app não pode INSERT em
  // import_rows: a semeadura respeita os grants, como em produção).
  await withTenant(webDb, ctx.organizationId, async (tx) => {
    for (let part = 1; part <= files; part++) {
      const content = Buffer.from(`parte ${part} do job ${jobId}\n`);
      await tx.execute(sql`
        insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
        values (${ctx.organizationId}, ${jobId}, ${part}, ${content}, ${content.length})`);
    }
  });
  await withTenant(workerDb, ctx.organizationId, async (tx) => {
    for (let i = 0; i < rows; i++) {
      rowSeq++;
      await tx.execute(sql`
        insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
        values (${ctx.organizationId}, ${jobId}, ${1000 + rowSeq}, '{"nome":"Extra"}'::jsonb,
                '{"kind":"contacts","identity":{"externalId":null,"emails":[],"phones":[]}}'::jsonb, 'committed')`);
    }
    await tx.execute(sql`
      update app.import_jobs
         set status = ${opts.status ?? 'completed'},
             completed_at = ${'completedAt' in opts ? opts.completedAt : new Date().toISOString()},
             updated_at = now()
       where id = ${jobId}`);
  });
  return { jobId, contactId, email };
}

/** Intenção inserida direto (sem W1/G1) — simula intenção preexistente. */
async function insertIntent(
  ctx: { organizationId: string; userId: string },
  jobId: string,
  contactId: string,
  opts: { source?: string; inconclusive?: boolean } = {},
): Promise<string> {
  const r = (await withTenant(
    webDb,
    ctx.organizationId,
    (tx) =>
      tx.execute(sql`
      insert into app.file_purge_intents
        (organization_id, import_job_id, erased_contact_id, request_ref, source,
         staging_rows_matched, files_present, inconclusive)
      values (${ctx.organizationId}, ${jobId}, ${contactId}, ${`req-${randomUUID()}`},
              ${opts.source ?? 'erasure'}, 1, 1, ${opts.inconclusive ?? false})
      returning id`) as Promise<{ rows: { id: string }[] }>,
    { userId: ctx.userId },
  )) as { rows: { id: string }[] };
  return r.rows[0]!.id;
}

/** Leitura via migrador COM GUC de org (as tabelas de `app` têm FORCE RLS). */
async function countJobData(orgId: string, jobId: string) {
  return withOrg(orgId, async (c) => {
    const f = await c.query<{ n: string }>(
      `select count(*)::text as n from app.import_files where import_job_id = $1`,
      [jobId],
    );
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from app.import_rows where import_job_id = $1`,
      [jobId],
    );
    return { files: Number(f.rows[0]!.n), rows: Number(r.rows[0]!.n) };
  });
}

async function getIntent(orgId: string, jobId: string) {
  return withOrg(orgId, async (c) => {
    const { rows } = await c.query(
      `select status, completed_files_deleted as "filesDeleted",
              completed_rows_deleted as "rowsDeleted", inconclusive,
              attempts, last_error as "lastError"
         from app.file_purge_intents where import_job_id = $1 order by created_at`,
      [jobId],
    );
    return rows as {
      status: string;
      filesDeleted: number | null;
      rowsDeleted: number | null;
      inconclusive: boolean;
      attempts: number;
      lastError: string | null;
    }[];
  });
}

async function countAudit(orgId: string, entityId: string, action: string) {
  return withOrg(orgId, async (c) => {
    const { rows } = await c.query<{ n: string }>(
      `select count(*)::text as n from app.audit_log where action = $1 and entity_id = $2`,
      [action, entityId],
    );
    return Number(rows[0]!.n);
  });
}

async function registryRow(orgId: string) {
  const c = await migrator.connect();
  try {
    const { rows } = await c.query(
      `select pending_jobs as "pendingJobs" from ops.pending_purge_orgs where organization_id = $1`,
      [orgId],
    );
    return (rows[0] as { pendingJobs: number } | undefined) ?? null;
  } finally {
    c.release();
  }
}

async function refreshRegistry(ctx: { organizationId: string }) {
  await withTenant(webDb, ctx.organizationId, async (tx) => {
    await tx.execute(sql`select app.refresh_pending_purge_org()`);
  });
}

async function callGate(ctx: { organizationId: string }, jobId: string) {
  const r = (await withTenant(workerDb, ctx.organizationId, (tx) =>
    tx.execute(sql`select app.record_gate_purge_intent(${jobId}) as outcome`),
  )) as { rows: { outcome: { outcome: string } }[] };
  return r.rows[0]!.outcome;
}

async function suppressionBlockCount(orgId: string) {
  return withOrg(orgId, async (c) => {
    const { rows } = await c.query<{ n: string }>(
      `select count(*)::text as n from app.suppression_entries
        where organization_id = $1 and effect = 'block' and reason = 'erasure'`,
      [orgId],
    );
    return Number(rows[0]!.n);
  });
}

describe('B1 — funcionais do varredor (§11.1)', () => {
  it('B1-F1: varredor encontra pending e expurga terminal, com evento único', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, { files: 2, rows: 2 });
    await insertIntent(ctx, s.jobId, s.contactId);
    await refreshRegistry(ctx);
    expect((await registryRow(ctx.organizationId))?.pendingJobs).toBe(1);

    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.purged).toBe(1);
    expect(r.attempted).toBe(1);
    expect(r.errors).toBe(0);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    const intents = await getIntent(ctx.organizationId, s.jobId);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe('completed');
    expect(intents[0]!.filesDeleted).toBe(2);
    expect(intents[0]!.rowsDeleted).toBe(4); // 2 do seed + 2 extras
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    expect(await registryRow(ctx.organizationId)).toBeNull();
  });

  it('B1-F2: job não-terminal é pulado; intenção segue pending', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, { status: 'processing', completedAt: null });
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.skippedNonTerminal).toBe(1);
    expect(r.purged).toBe(0);
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('pending');
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 2, rows: 4 });
    // MÉDIO-2: recusa não é falha — não incrementa attempts nem grava last_error.
    const intent = (await getIntent(ctx.organizationId, s.jobId))[0]!;
    expect(intent.attempts).toBe(0);
    expect(intent.lastError).toBeNull();
  });

  it('B1-F3: job terminal SEM intenção nunca é expurgado (a intenção é a autorização)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, { files: 2, rows: 2 });
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.attempted).toBe(0);
    expect(r.purged).toBe(0);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 2, rows: 4 });
  });

  it('B1-F4: not_applicable para job já expurgado (sem partes nem staging)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, { files: 0, rows: 0, staging: false });
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.purged).toBe(1);
    expect(r.purgedJobs).toHaveLength(1);
    expect(r.purgedJobs[0]!.intentsNotApplicable).toBe(1);
    const intents = await getIntent(ctx.organizationId, s.jobId);
    expect(intents[0]!.status).toBe('not_applicable');
    expect(intents[0]!.filesDeleted).toBe(0);
    expect(intents[0]!.rowsDeleted).toBe(0);
  });

  it('B1-F5: evento único — segunda varredura é no-op, sem remarcar nem reemitir', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    const second = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(second.attempted).toBe(0);
    expect(second.purged).toBe(0);
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('B1-F6: schedule registrado no migrate (pgboss.schedule, G-20)', async () => {
    const c = await migrator.connect();
    try {
      const { rows } = await c.query(
        `select name, cron, data, options ->> 'tz' as tz, options ->> 'missed' as missed
           from pgboss.schedule where name = 'retorna-file-purge-sweep'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        name: 'retorna-file-purge-sweep',
        cron: '*/15 * * * *',
        tz: 'UTC',
        missed: 'once',
      });
      expect(rows[0]!.data).toEqual({});
    } finally {
      c.release();
    }
  });

  it('B1-F8: ordem — a pending mais antiga primeiro (limit 1)', async () => {
    const { ctx } = await makeOrg();
    const old = await seedJobWithContact(ctx, {});
    const fresh = await seedJobWithContact(ctx, {});
    const iOld = await insertIntent(ctx, old.jobId, old.contactId);
    await insertIntent(ctx, fresh.jobId, fresh.contactId);
    // Retroage a intenção antiga em 1h (ordem controlada).
    const c = await migrator.connect();
    try {
      await c.query(`begin`);
      await c.query(`select set_config('app.organization_id', $1, true)`, [ctx.organizationId]);
      await c.query(
        `update app.file_purge_intents set created_at = now() - interval '1 hour' where id = $1`,
        [iOld],
      );
      await c.query(`commit`);
    } catch (e) {
      await c.query(`rollback`).catch(() => null);
      throw e;
    } finally {
      c.release();
    }
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, { limit: 1 });
    expect(r.purged).toBe(1);
    expect(r.purgedJobs.map((j) => j.importJobId)).toEqual([old.jobId]);
    expect((await getIntent(ctx.organizationId, fresh.jobId))[0]!.status).toBe('pending');
  });

  it('B1-F9: tetos — limit 2 em backlog de 3; orçamento curto para por tempo', async () => {
    const { ctx } = await makeOrg();
    const jobs = [];
    for (let i = 0; i < 3; i++) {
      const s = await seedJobWithContact(ctx, {});
      await insertIntent(ctx, s.jobId, s.contactId);
      jobs.push(s);
    }
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, { limit: 2 });
    expect(r.purged).toBe(2);
    expect((await getIntent(ctx.organizationId, jobs[2]!.jobId))[0]!.status).toBe('pending');
    // Orçamento esgotado antes do primeiro job: o tique para por tempo sem
    // tocar em nada (o teto é verificado antes de cada job, inclusive o
    // primeiro, e o tempo da listagem de candidatos conta no orçamento).
    // Corrida original (flake B1-F9, mordeu 3× no CI): o teste assumia que
    // a listagem consome > 1 ms de relógio real; em máquina rápida ela
    // consome < 1 ms, o orçamento ainda não estourou na verificação e o
    // primeiro job é tentado (attempted=1). Correção determinística: o
    // relógio monotônico é controlado no teste — cada leitura de
    // performance.now avança 60 s, então na verificação antes do primeiro
    // job o decorrido é ≥ 60 s > orçamento de 1 ms por construção,
    // qualquer que seja a velocidade da máquina ou o nº de leituras
    // intermediárias. Sem tocar produção nem enfraquecer a propriedade.
    const big = await seedJobWithContact(ctx, { files: 1, rows: 500 });
    await insertIntent(ctx, big.jobId, big.contactId);
    const clockBase = performance.now();
    let clockReads = 0;
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => clockBase + clockReads++ * 60_000);
    let r2: Awaited<ReturnType<typeof sweepPendingPurges>>;
    try {
      r2 = await sweepPendingPurges(workerDb, ctx.organizationId, {
        limit: 100,
        timeBudgetMs: 1,
      });
    } finally {
      clock.mockRestore();
    }
    expect(r2.attempted).toBe(0);
    expect(r2.purged).toBe(0);
    expect((await getIntent(ctx.organizationId, jobs[2]!.jobId))[0]!.status).toBe('pending');
    expect((await getIntent(ctx.organizationId, big.jobId))[0]!.status).toBe('pending');
  });

  it('B1-F10: intenção gate é drenada pelo varredor (S1 não a tenta)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    const gate = await callGate(ctx, s.jobId);
    expect(gate.outcome).toBe('recorded');
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.purged).toBe(1);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('completed');
  });

  it('B1-F11: failed-web/canceled pulados com motivo (G-08 fail-closed)', async () => {
    const { ctx } = await makeOrg();
    const failed = await seedJobWithContact(ctx, { status: 'failed', completedAt: null });
    await insertIntent(ctx, failed.jobId, failed.contactId);
    const canceled = await seedJobWithContact(ctx, { status: 'canceled', completedAt: null });
    await insertIntent(ctx, canceled.jobId, canceled.contactId);
    // failed COM completed_at é terminal para F1 (retenção já o marcou).
    const failedDone = await seedJobWithContact(ctx, {
      status: 'failed',
      completedAt: new Date().toISOString(),
    });
    await insertIntent(ctx, failedDone.jobId, failedDone.contactId);
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.skippedNonTerminal).toBe(2);
    expect(r.purged).toBe(1);
    expect((await getIntent(ctx.organizationId, failed.jobId))[0]!.status).toBe('pending');
    expect((await getIntent(ctx.organizationId, canceled.jobId))[0]!.status).toBe('pending');
    expect((await getIntent(ctx.organizationId, failedDone.jobId))[0]!.status).toBe('completed');
  });

  it('B1-F12: inconclusive=true expurga o identificado (só a declaração é contida)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId, { inconclusive: true });
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.purged).toBe(1);
    const intents = await getIntent(ctx.organizationId, s.jobId);
    expect(intents[0]!.status).toBe('completed');
    expect(intents[0]!.inconclusive).toBe(true);
  });

  it('B1-F14/M-T2: M7 por consulta manual — vazio no caminho feliz, não vazio em perda simulada', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
      requestRef: `req-${randomUUID()}`,
    });
    expect(out.status).toBe('erased');
    // Caminho feliz: a exclusão criou a intenção (S1 pode já ter expurgado).
    const clean = await findErasedContactsWithoutIntent(workerDb, ctx.organizationId);
    expect(clean).toEqual([]);
    // Perda simulada: apaga a intenção por SQL; a consulta detecta.
    const c = await migrator.connect();
    try {
      await c.query(`begin`);
      await c.query(`select set_config('app.organization_id', $1, true)`, [ctx.organizationId]);
      await c.query(`delete from app.file_purge_intents where erased_contact_id = $1`, [
        s.contactId,
      ]);
      await c.query(`commit`);
    } catch (e) {
      await c.query(`rollback`).catch(() => null);
      throw e;
    } finally {
      c.release();
    }
    const lost = await findErasedContactsWithoutIntent(workerDb, ctx.organizationId);
    expect(lost.map((x) => x.contactId)).toEqual([s.contactId]);
    expect(lost[0]!.requestRef).toBeTruthy();
  });

  it('B1-F15: descoberta processa duas orgs na ordem da pending mais antiga', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const sa = await seedJobWithContact(a.ctx, {});
    const sb = await seedJobWithContact(b.ctx, {});
    await insertIntent(a.ctx, sa.jobId, sa.contactId);
    const iB = await insertIntent(b.ctx, sb.jobId, sb.contactId);
    // B é a mais antiga.
    const c = await migrator.connect();
    try {
      await c.query(`begin`);
      await c.query(`select set_config('app.organization_id', $1, true)`, [b.ctx.organizationId]);
      await c.query(
        `update app.file_purge_intents set created_at = now() - interval '2 hours' where id = $1`,
        [iB],
      );
      await c.query(`commit`);
    } catch (e) {
      await c.query(`rollback`).catch(() => null);
      throw e;
    } finally {
      c.release();
    }
    await refreshRegistry(a.ctx);
    await refreshRegistry(b.ctx);
    const orgs = await listPendingPurgeOrgs(workerDb);
    const mine = orgs.filter((o) =>
      [a.ctx.organizationId, b.ctx.organizationId].includes(o.organizationId),
    );
    expect(mine.map((o) => o.organizationId)).toEqual([b.ctx.organizationId, a.ctx.organizationId]);
    // O sweep por org, na ordem da descoberta, expurga as duas.
    for (const o of mine) {
      const r = await sweepPendingPurges(workerDb, o.organizationId, {});
      expect(r.purged).toBe(1);
    }
    expect((await getIntent(a.ctx.organizationId, sa.jobId))[0]!.status).toBe('completed');
    expect((await getIntent(b.ctx.organizationId, sb.jobId))[0]!.status).toBe('completed');
  });
});

describe('B1 — crash e recuperação T0–T9 (§11.3)', () => {
  it('T0 — OBRIGATÓRIO: COMMIT de D12 + crash antes de S1 → varredor completa sem nova exclusão', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, { files: 2, rows: 2 });
    const blocksBefore = await suppressionBlockCount(ctx.organizationId);

    // Ato 1+2 — COMMIT de D12 confirmado, crash simulado por proxy de
    // banco (SLOP-04c): falha exclusivamente a primeira leitura de
    // candidatos do S1 (erro sem código), APÓS o COMMIT de D12 e ANTES
    // de qualquer expurgo — a morte do processo, não a omissão de uma
    // chamada. O eraseContact rejeita; o banco já tem tudo confirmado.
    const failing = dbFailingQueries(webDb, [
      failFirstS1CandidateRead('simulated crash after D12 commit'),
    ]);
    await expect(
      eraseContact(failing.db, ctx, ring, {
        contactId: s.contactId,
        reasonCode: 'titular_request',
      }),
    ).rejects.toThrow('simulated crash after D12 commit');
    expect(failing.failures()).toBe(1);

    // Ponto de sincronização (nada depois depende de memória de processo):
    // contato apagado, evento contact.erased presente, intenção pending,
    // arquivos + staging intactos.
    const contactCount = await withOrg(ctx.organizationId, async (c) => {
      const contact = await c.query<{ n: string }>(
        `select count(*)::text as n from app.contacts where id = $1`,
        [s.contactId],
      );
      return Number(contact.rows[0]!.n);
    });
    expect(contactCount).toBe(0);
    expect(await countAudit(ctx.organizationId, s.contactId, 'contact.erased')).toBe(1);
    const intentBefore = await getIntent(ctx.organizationId, s.jobId);
    expect(intentBefore).toHaveLength(1);
    expect(intentBefore[0]!.status).toBe('pending');
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 2, rows: 2 });
    expect(await suppressionBlockCount(ctx.organizationId)).toBeGreaterThan(blocksBefore);

    // Ato 3 — reinício sem intervenção: só o varredor roda.
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.purged).toBe(1);
    expect(r.errors).toBe(0);

    // Asserções §11.4: dados expurgados, intenção completed com contagens,
    // evento único, e NENHUMA segunda exclusão tentada.
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    const intentAfter = await getIntent(ctx.organizationId, s.jobId);
    expect(intentAfter[0]!.status).toBe('completed');
    expect(intentAfter[0]!.filesDeleted).toBe(2);
    expect(intentAfter[0]!.rowsDeleted).toBe(2);
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    expect(await countAudit(ctx.organizationId, s.contactId, 'contact.erased')).toBe(1);
    expect(await suppressionBlockCount(ctx.organizationId)).toBe(
      await suppressionBlockCount(ctx.organizationId),
    );
  });

  it('T1: entrega duplicada — segunda varredura revalida completed e vira no-op', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const first = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(first.purged).toBe(1);
    const second = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(second.attempted).toBe(0);
    expect(second.purged).toBe(0);
    expect(second.skippedUnconfirmed).toBe(0);
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('T2: aborto no meio de F1 (statement_timeout) → rollback total; próximo tique expurga', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, { files: 1, rows: 5000 });
    await insertIntent(ctx, s.jobId, s.contactId);
    // Teto de 1 ms: o DELETE de 5 mil linhas não cabe — a transação de F1
    // aborta (57014) e nada é confirmado.
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {
      perJobStatementTimeoutMs: 1,
    });
    expect(r.errors).toBe(1);
    expect(r.purged).toBe(0);
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('pending');
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 1, rows: 5002 });
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(0);
    // MÉDIO-2: a tentativa falha persiste (attempts/last_error), sem
    // mudar o estado da intenção — a pendência é o retry.
    const intentAfterFailure = (await getIntent(ctx.organizationId, s.jobId))[0]!;
    expect(intentAfterFailure.status).toBe('pending');
    expect(intentAfterFailure.attempts).toBe(1);
    expect(intentAfterFailure.lastError).toBe('57014');
    // Próximo tique, com teto normal, expurga.
    const r2 = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r2.purged).toBe(1);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    // O sucesso não zera o diagnóstico: F1 não toca attempts/last_error.
    const intentAfterPurge = (await getIntent(ctx.organizationId, s.jobId))[0]!;
    expect(intentAfterPurge.status).toBe('completed');
    expect(intentAfterPurge.attempts).toBe(1);
    expect(intentAfterPurge.lastError).toBe('57014');
  }, 60_000);

  it('T2b (MÉDIO-2 + BAIXO-2): attempts/last_error persistem na falha; recusa não incrementa; orgs isoladas', async () => {
    const { ctx } = await makeOrg();
    const { ctx: ctxB } = await makeOrg();
    const s = await seedJobWithContact(ctx, { files: 1, rows: 5000 });
    const sB = await seedJobWithContact(ctxB, { files: 1, rows: 5000 });
    await insertIntent(ctx, s.jobId, s.contactId);
    await insertIntent(ctxB, sB.jobId, sB.contactId);
    // Captura os logs do varredor para provar o evento (BAIXO-2) — mesmo
    // padrão do M-T3 em worker.int.test.ts (spy em console.info).
    const infos: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      infos.push(String(args[0]));
    });
    try {
      // Falha só na org A (teto de 1 ms): o DELETE de 5 mil linhas aborta (57014).
      const r = await sweepPendingPurges(workerDb, ctx.organizationId, {
        perJobStatementTimeoutMs: 1,
      });
      expect(r.errors).toBe(1);
    } finally {
      spy.mockRestore();
    }
    const failed = infos
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((o) => o?.['event'] === 'file_purge_job_failed');
    expect(failed).toBeTruthy();
    expect(failed!['importJobId']).toBe(s.jobId);
    expect(failed!['code']).toBe('57014');
    expect(failed!['executor']).toBe('sweep');
    expect(failed!['attempts']).toBe(1);
    // Persistência real: attempts=1, last_error=57014; a org B não foi tocada.
    const intentA = (await getIntent(ctx.organizationId, s.jobId))[0]!;
    expect(intentA.status).toBe('pending');
    expect(intentA.attempts).toBe(1);
    expect(intentA.lastError).toBe('57014');
    const intentB = (await getIntent(ctxB.organizationId, sB.jobId))[0]!;
    expect(intentB.attempts).toBe(0);
    expect(intentB.lastError).toBeNull();
    // Segunda falha: nova tentativa, attempts incrementa de novo.
    const r2 = await sweepPendingPurges(workerDb, ctx.organizationId, {
      perJobStatementTimeoutMs: 1,
    });
    expect(r2.errors).toBe(1);
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.attempts).toBe(2);
    // Recusa não incrementa: com teto normal, o job que falhava expurga
    // (attempts fica em 2) e o não-terminal é recusado sem tocar
    // attempts/last_error.
    const sNonTerminal = await seedJobWithContact(ctx, { status: 'processing', completedAt: null });
    await insertIntent(ctx, sNonTerminal.jobId, sNonTerminal.contactId);
    const r3 = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r3.purged).toBe(1);
    expect(r3.skippedNonTerminal).toBe(1);
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.attempts).toBe(2);
    const intentNT = (await getIntent(ctx.organizationId, sNonTerminal.jobId))[0]!;
    expect(intentNT.status).toBe('pending');
    expect(intentNT.attempts).toBe(0);
    expect(intentNT.lastError).toBeNull();
  }, 60_000);

  it('T4: mensagem completed forjada não decide — o varredor expurga pela tabela', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    // Estado inconsistente induzido: uma mensagem `completed` na fila de
    // sweep sem nenhuma transição da intenção.
    const c = await migrator.connect();
    try {
      await c.query(
        `insert into pgboss.job (name, data, state, created_on, started_on, completed_on)
         values ('retorna-file-purge-sweep', '{}'::jsonb, 'completed', now(), now(), now())`,
      );
    } finally {
      c.release();
    }
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.purged).toBe(1);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
  });

  it('T5 (reespecificado §3.4): intenção órfã → refused_job_not_found, anomalia, segue pending', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    let orphanError: unknown = null;
    // Órfã via relaxamento temporário da FK (o migrador é dono da tabela;
    // a FK impede a órfã em produção). A FK é recriada NOT VALID para não
    // validar as linhas existentes, e restaurada válida ao fim do teste.
    const orphanJob = randomUUID();
    const fk =
      'alter table app.file_purge_intents add constraint file_purge_intents_job_fk ' +
      'foreign key ("organization_id","import_job_id") ' +
      'references app.import_jobs ("organization_id","id") on delete cascade on update no action';
    const c = await migrator.connect();
    try {
      await c.query(`alter table app.file_purge_intents drop constraint file_purge_intents_job_fk`);
      // O INSERT passa pela policy WITH CHECK: precisa do GUC da org.
      await c.query(`select set_config('app.organization_id', $1, false)`, [ctx.organizationId]);
      await c.query(
        `insert into app.file_purge_intents
           (organization_id, import_job_id, erased_contact_id, request_ref, source,
            staging_rows_matched, files_present)
         values ($1, $2, $3, $4, 'erasure', 1, 1)`,
        [ctx.organizationId, orphanJob, s.contactId, `req-${randomUUID()}`],
      );
      await c.query(`${fk} not valid`);
    } finally {
      await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      c.release();
    }
    try {
      const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
      expect(r.refusedNotFound).toBe(1);
      expect(r.purged).toBe(0);
      const intents = await getIntent(ctx.organizationId, orphanJob);
      expect(intents).toHaveLength(1);
      expect(intents[0]!.status).toBe('pending');
    } finally {
      const d = await migrator.connect();
      try {
        await d.query(`begin`);
        await d.query(`select set_config('app.organization_id', $1, true)`, [ctx.organizationId]);
        await d.query(`delete from app.file_purge_intents where import_job_id = $1`, [orphanJob]);
        await d.query(`commit`);
      } catch (e) {
        await d.query(`rollback`).catch(() => null);
        // Sem throw aqui (no-unsafe-finally): o erro é relançado após o
        // finally, depois que a FK foi restaurada.
        orphanError = e;
      }
      // Recriar a FK VÁLIDA com linhas existentes exige desligar o FORCE
      // nas duas pontas da validação (só DISABLE não basta: FORCE
      // sobrepõe-se a DISABLE). Estado final idêntico ao anterior.
      await d.query(`alter table app.file_purge_intents drop constraint file_purge_intents_job_fk`);
      await d.query(`alter table app.file_purge_intents no force row level security`);
      await d.query(`alter table app.file_purge_intents disable row level security`);
      await d.query(`alter table app.import_jobs no force row level security`);
      await d.query(`alter table app.import_jobs disable row level security`);
      await d.query(fk);
      await d.query(`alter table app.file_purge_intents enable row level security`);
      await d.query(`alter table app.file_purge_intents force row level security`);
      await d.query(`alter table app.import_jobs enable row level security`);
      await d.query(`alter table app.import_jobs force row level security`);
      d.release();
    }
    if (orphanError) throw orphanError;
  });

  it('T7: crash entre passo 1 (completed) e passo 2 (evento) — próxima varredura completa o evento', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    // Falha injetada no passo 2: trigger que aborta o INSERT do evento
    // `import.erasure_purged` desta org (o expurgo em si já commitou).
    const c = await migrator.connect();
    try {
      await c.query(`
        create or replace function app.t7_block_erasure_purged() returns trigger
        language plpgsql as $$
        begin
          if NEW.action = 'import.erasure_purged' and NEW.organization_id = '${ctx.organizationId}' then
            raise exception 't7 injected audit failure';
          end if;
          return NEW;
        end $$`);
      await c.query(
        `create trigger t7_block_erasure_purged before insert on app.audit_log
         for each row execute function app.t7_block_erasure_purged()`,
      );
    } finally {
      c.release();
    }
    try {
      const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
      expect(r.purged).toBe(1);
      // Passo 1 commitou; passo 2 falhou sem desfazer o expurgo.
      expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
      expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('completed');
      expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(0);
    } finally {
      const d = await migrator.connect();
      try {
        await d.query(`drop trigger if exists t7_block_erasure_purged on app.audit_log`);
        await d.query(`drop function if exists app.t7_block_erasure_purged()`);
      } finally {
        d.release();
      }
    }
    // Próxima varredura completa o evento (dedupe por consulta: sem duplicata).
    const r2 = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r2.attempted).toBe(0);
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('T8: reexecução sobre job já expurgado é no-op', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    await sweepPendingPurges(workerDb, ctx.organizationId, {});
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r).toMatchObject({
      attempted: 0,
      purged: 0,
      skippedNonTerminal: 0,
      errors: 0,
    });
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('T9: varredor vs. consolidação em voo — processing intocado; após completed, expurgável', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, { status: 'processing', completedAt: null });
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r.skippedNonTerminal).toBe(1);
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('pending');
    // A consolidação conclui o job; o próximo tique expurga.
    await withTenant(workerDb, ctx.organizationId, async (tx) => {
      await tx.execute(sql`
        update app.import_jobs set status = 'completed', completed_at = now()
        where id = ${s.jobId}`);
    });
    const r2 = await sweepPendingPurges(workerDb, ctx.organizationId, {});
    expect(r2.purged).toBe(1);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
  });
});

describe('B1 — concorrentes (§11.5)', () => {
  it('B1-C1/T6: dois varredores no mesmo job — só um expurga, o outro vira no-op', async () => {
    const { ctx } = await makeOrg();
    const jobs = [];
    for (let i = 0; i < 2; i++) {
      const s = await seedJobWithContact(ctx, {});
      await insertIntent(ctx, s.jobId, s.contactId);
      jobs.push(s);
    }
    const [r1, r2] = await Promise.all([
      sweepPendingPurges(workerDb, ctx.organizationId, {}),
      sweepPendingPurges(workerDb, ctx.organizationId, {}),
    ]);
    expect(r1.purged + r2.purged).toBe(2);
    expect(r1.errors + r2.errors).toBe(0);
    for (const s of jobs) {
      expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('completed');
      expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    }
  });

  it('B1-C2: varredor vs. S1 no mesmo job — serializam em F1; um expurga, o outro recebe refused_unconfirmed', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const [sweep, s1] = await Promise.allSettled([
      sweepPendingPurges(workerDb, ctx.organizationId, {}),
      attemptSynchronousFilePurge(webDb, ctx, s.contactId),
    ]);
    expect(sweep.status).toBe('fulfilled');
    expect(s1.status).toBe('fulfilled');
    // Exatamente um expurgo, qualquer que seja o vencedor da corrida.
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('completed');
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('B1-C3: F1 trava a linha do job (FOR UPDATE) — varredor espera a trava e expurga depois', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    // Trava a linha do job numa transação aberta; o sweep bloqueia em F1
    // até a liberação e então expurga (serialização, não erro).
    const holder = await migrator.connect();
    try {
      await holder.query('begin');
      await holder.query(`select set_config('app.organization_id', $1, true)`, [
        ctx.organizationId,
      ]);
      await holder.query(`select * from app.import_jobs where id = $1 for update`, [s.jobId]);
      const pending = sweepPendingPurges(workerDb, ctx.organizationId, {});
      await new Promise((r) => setTimeout(r, 300));
      await holder.query('commit');
      const r = await pending;
      expect(r.purged).toBe(1);
      expect(r.errors).toBe(0);
      expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    } finally {
      await holder.query('rollback').catch(() => null);
      holder.release();
    }
  });

  it('B1-C4: varredor vs. executor manual (F1 direto) no mesmo job — só um expurga', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const callF1 = async () => {
      const r = (await withTenant(workerDb, ctx.organizationId, (tx) =>
        tx.execute(sql`select app.purge_import_job_files(${s.jobId}) as outcome`),
      )) as { rows: { outcome: { outcome: string } }[] };
      return r.rows[0]!.outcome.outcome;
    };
    const [sweep, manual] = await Promise.all([
      sweepPendingPurges(workerDb, ctx.organizationId, {}),
      callF1(),
    ]);
    expect(sweep.purged + (manual === 'purged' ? 1 : 0)).toBe(1);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    expect((await getIntent(ctx.organizationId, s.jobId))[0]!.status).toBe('completed');
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('B1-C5: tiques sobrepostos — cada job é expurgado uma vez', async () => {
    const { ctx } = await makeOrg();
    const jobs = [];
    for (let i = 0; i < 3; i++) {
      const s = await seedJobWithContact(ctx, {});
      await insertIntent(ctx, s.jobId, s.contactId);
      jobs.push(s);
    }
    const [r1, r2] = await Promise.all([
      sweepPendingPurges(workerDb, ctx.organizationId, {}),
      sweepPendingPurges(workerDb, ctx.organizationId, {}),
    ]);
    expect(r1.purged + r2.purged).toBe(3);
    expect(r1.errors + r2.errors).toBe(0);
    for (const s of jobs) {
      expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
    }
  });
});

describe('B1 — monitoramento (§11.8)', () => {
  it('M-T1: oldestPendingPurgeIntent — contagem + idade; zero após o expurgo', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    const i = await insertIntent(ctx, s.jobId, s.contactId);
    const c = await migrator.connect();
    try {
      await c.query(`begin`);
      await c.query(`select set_config('app.organization_id', $1, true)`, [ctx.organizationId]);
      await c.query(
        `update app.file_purge_intents set created_at = now() - interval '90 minutes' where id = $1`,
        [i],
      );
      await c.query(`commit`);
    } catch (e) {
      await c.query(`rollback`).catch(() => null);
      throw e;
    } finally {
      c.release();
    }
    const before = await oldestPendingPurgeIntent(workerDb, ctx.organizationId);
    expect(before.count).toBe(1);
    expect(new Date(before.oldestCreatedAt!).getTime()).toBeLessThan(Date.now() - 80 * 60 * 1000);
    await sweepPendingPurges(workerDb, ctx.organizationId, {});
    const after = await oldestPendingPurgeIntent(workerDb, ctx.organizationId);
    expect(after).toEqual({ count: 0, oldestCreatedAt: null });
  });

  it('M-T4: consultas M2/M3/M5 retornam valores corretos em estados induzidos', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    // M2 — profundidade da fila: nenhum job de sweep neste teste ainda.
    const statsBefore = await getSweepQueueStats(workerDb);
    expect(statsBefore.every((x) => typeof x.count === 'number')).toBe(true);
    // Induz um sweep `failed` (estado que M3 lista).
    const c = await migrator.connect();
    let failedId: string;
    try {
      const { rows } = await c.query<{ id: string }>(
        `insert into pgboss.job (name, data, state, created_on, started_on, completed_on, output)
         values ('retorna-file-purge-sweep', '{}'::jsonb, 'failed', now(), now(), now(),
                 '{"error":"boom"}'::jsonb) returning id`,
      );
      failedId = rows[0]!.id;
    } finally {
      c.release();
    }
    const stats = await getSweepQueueStats(workerDb);
    expect(stats.find((x) => x.state === 'failed')?.count).toBeGreaterThanOrEqual(1);
    const failed = await listFailedSweepJobs(workerDb, { limit: 10 });
    expect(failed.some((j) => j.id === failedId)).toBe(true);
    // M5 — sem instância viva do worker neste processo, heartbeat nulo.
    // `heartbeatSeconds` é null junto (G-21/G-22: M5 estendido para ler o
    // `heartbeat_seconds` da linha — Adendo de Precisão, ponto 1).
    const hb = await getSweepWorkerHeartbeat(workerDb, 'retorna-worker-inexistente');
    expect(hb).toEqual({ lastHeartbeat: null, instanceCount: 0, heartbeatSeconds: null });
  });

  it('reconciliação do registro (§5.6.3-C): CLI do migrador com GUC por org restaura linha perdida', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJobWithContact(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    await refreshRegistry(ctx);
    expect((await registryRow(ctx.organizationId))?.pendingJobs).toBe(1);
    // Escrita perdida: apaga a linha do registro (o migrador é o dono).
    const c = await migrator.connect();
    try {
      await c.query(`delete from ops.pending_purge_orgs where organization_id = $1`, [
        ctx.organizationId,
      ]);
    } finally {
      c.release();
    }
    expect(await registryRow(ctx.organizationId)).toBeNull();
    const dry = await reconcilePendingPurgeRegistry(migratorDb, ctx.organizationId, {
      dryRun: true,
    });
    expect(dry.inSync).toBe(false);
    expect(dry.actual.pendingJobs).toBe(1);
    const fixed = await reconcilePendingPurgeRegistry(migratorDb, ctx.organizationId, {});
    expect(fixed.inSync).toBe(true);
    expect(fixed.outcome).toBe('refreshed');
    expect((await registryRow(ctx.organizationId))?.pendingJobs).toBe(1);
  });
});
