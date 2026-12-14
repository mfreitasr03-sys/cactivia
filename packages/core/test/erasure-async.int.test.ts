import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember, withTenant, type Database } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  eraseContact,
  isErasureSuppressed,
  listErasureRequests,
  listPendingErasureOrgs,
  processErasureRequest,
  publicKeyFromSeed,
  requeueFailedErasureRequest,
  runErasureAsyncTick,
} from '../src/policy';
import {
  findErasedContactsWithoutIntent,
  runMonitorCheck,
  sweepPendingPurges,
} from '../src/imports';
import { urls } from './env';

/**
 * Etapa 2.7c-5 — exclusão assíncrona acima do teto (T1–T11 da
 * especificação §4; T12 é o benchmark scripts/bench-erasure-async.ts).
 * Semeadura via migrador com GUC de org; a solicitação nasce pela web
 * (eraseContact com teto reduzido por hook) e o executor roda como worker.
 */

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, '..', '..', '..');
const tsx = join(repoRoot, 'node_modules', '.bin', 'tsx');
const execFileAsync = promisify(execFile);

const webDb = createDatabase(urls.app, 'test-erasure-async-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-erasure-async-worker');
const monitorDb = createDatabase(urls.monitor, 'test-erasure-async-monitor');
const migrator = new pg.Pool({ connectionString: urls.migrator });

const K1 = Buffer.alloc(32, 41).toString('base64');
const ring = parseSuppressionKeyring(`v1:${K1}`, 'v1');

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
  await migrator.query(`delete from pgboss.job where name = 'retorna-erasure-async'`);
  await Promise.allSettled([
    webDb.$client.end(),
    workerDb.$client.end(),
    monitorDb.$client.end(),
    migrator.end(),
  ]);
});

let seq = 0;
async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `async-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Async ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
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

async function count(c: pg.PoolClient, q: string, params: unknown[]): Promise<number> {
  const { rows } = await c.query<{ n: number }>(q, params);
  return rows[0]!.n;
}

interface Seeded {
  contactId: string;
  sourceId: string;
  jobId: string;
  email: string;
}

async function seedPerson(
  ctx: { organizationId: string; userId: string },
  opts: {
    email?: string;
    whatsapp?: string;
    externalId?: string;
    stagingRows?: number;
    dealsWithCompany?: number;
    dealsNoCompany?: number;
    jobStatus?: 'completed' | 'uploading';
    withFile?: boolean;
  } = {},
): Promise<Seeded> {
  const orgId = ctx.organizationId;
  const email = opts.email ?? `alvo-${randomUUID().slice(0, 8)}@x.com`;
  const { sourceId, jobId } = await withMember(webDb, ctx, async (tx) => {
    const src = await tx.execute<{ id: string }>(sql`
      insert into app.data_sources (organization_id, type, name, created_by)
      values (${orgId}, 'csv', ${`Fonte ${randomUUID().slice(0, 8)}`}, ${ctx.userId})
      returning id`);
    const job = await tx.execute<{ id: string }>(sql`
      insert into app.import_jobs
        (organization_id, data_source_id, kind, status, created_by, file_sha256, completed_at)
      values (${orgId}, ${src.rows[0]!.id}, 'contacts', ${opts.jobStatus ?? 'completed'},
              ${ctx.userId}, ${'a'.repeat(64)},
              ${opts.jobStatus === 'uploading' ? null : sql`now()`})
      returning id`);
    return { sourceId: src.rows[0]!.id, jobId: job.rows[0]!.id };
  });
  const contactId = await withOrg(orgId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, 'Pessoa Teste', 'lead') returning id`,
      [orgId],
    );
    const cid = ct[0]!.id;
    const { rows: ch } = await c.query<{ id: string }>(
      `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
       values ($1, $2, 'email', $3) returning id`,
      [orgId, cid, email],
    );
    await c.query(
      `insert into app.communication_permissions
         (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
          source, evidence, captured_at)
       values ($1, $2, 'email', 'commercial_reactivation', 'consent', 'granted',
               'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
      [orgId, ch[0]!.id],
    );
    if (opts.whatsapp) {
      await c.query(
        `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
         values ($1, $2, 'whatsapp', $3)`,
        [orgId, cid, opts.whatsapp],
      );
    }
    await c.query(
      `insert into app.timeline_events
         (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
       values ($1, $2, 'note', now(), 'csv_import', $3, 'interação')`,
      [orgId, cid, randomUUID()],
    );
    await c.query(
      `insert into app.field_observations
         (organization_id, contact_id, field, value, source)
       values ($1, $2, 'full_name', '"Pessoa Teste"'::jsonb, 'csv_import')`,
      [orgId, cid],
    );
    if (opts.externalId) {
      await c.query(
        `insert into app.external_refs
           (organization_id, data_source_id, entity_type, external_id, contact_id)
         values ($1, $2, 'contact', $3, $4)`,
        [orgId, sourceId, opts.externalId, cid],
      );
    }
    if ((opts.dealsWithCompany ?? 0) > 0) {
      const { rows: co } = await c.query<{ id: string }>(
        `insert into app.companies (organization_id, name, name_normalized)
         values ($1, 'Empresa Compradora', 'empresa compradora') returning id`,
        [orgId],
      );
      for (let i = 0; i < (opts.dealsWithCompany ?? 0); i++) {
        await c.query(
          `insert into app.deals (organization_id, contact_id, company_id, title, status,
                                  amount, currency, raw)
           values ($1, $2, $3, 'Proposta', 'open', 10, 'BRL', '{"nome":"Pessoa"}'::jsonb)`,
          [orgId, cid, co[0]!.id],
        );
      }
    }
    for (let i = 0; i < (opts.dealsNoCompany ?? 0); i++) {
      await c.query(
        `insert into app.deals (organization_id, contact_id, title, status, amount, currency)
         values ($1, $2, 'Avulso', 'open', 10, 'BRL')`,
        [orgId, cid],
      );
    }
    const staging = opts.stagingRows ?? 2;
    const identity = {
      externalId: opts.externalId ?? null,
      emails: [email],
      phones: opts.whatsapp ? [opts.whatsapp] : [],
    };
    if (staging > 0) {
      await c.query(
        `insert into app.import_rows
           (organization_id, import_job_id, row_number, raw, normalized, status, contact_id)
         select $1, $2, g, '{"email":"x"}'::jsonb, $3::jsonb, 'committed', $4
           from generate_series(1, $5) as g`,
        [orgId, jobId, JSON.stringify({ kind: 'contacts', identity }), cid, staging],
      );
    }
    if (opts.withFile) {
      await c.query(
        `insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
         values ($1, $2, 1, 'bytes-do-titular'::bytea, 16)`,
        [orgId, jobId],
      );
    }
    return cid;
  });
  return { contactId, sourceId, jobId, email };
}

/** Cria a solicitação via caminho real (teto reduzido por hook de teste). */
async function requestAsync(
  ctx: { organizationId: string; userId: string },
  contactId: string,
  maxAffectedRowsOverride = 3,
) {
  const out = await eraseContact(
    webDb,
    ctx,
    ring,
    { contactId, reasonCode: 'titular_request', requestRef: 'req-async-1' },
    { maxAffectedRowsOverride },
  );
  if (out.status !== 'erasure_requires_async') {
    throw new Error(`esperado erasure_requires_async, veio ${out.status}`);
  }
  return out;
}

async function runProcess(orgId: string, requestId: string, extra: object = {}) {
  return processErasureRequest(workerDb, orgId, requestId, { keyring: ring, ...extra });
}

/**
 * L-2 (SLOP-02.1): envolve o Database para falhar (57014) só nas consultas
 * cujo texto menciona file_purge_intents — no executor assíncrono, só o S1
 * pós-fechamento consulta essa tabela em TS (consulta inicial e agregado);
 * as fases chamam funções SQL. Exercita o wrapper real pelo ponto de
 * entrada público, sem hook/export novo em produção.
 */
function dbFailingPurgeIntents(db: Database): Database {
  const wrapTx = (tx: object): object =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return async (query: unknown) => {
            if (JSON.stringify(query).includes('file_purge_intents')) {
              throw Object.assign(new Error('falha simulada do S1 (teste L-2)'), {
                code: '57014',
              });
            }
            return (target as { execute: (q: unknown) => Promise<unknown> }).execute(query);
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'transaction') {
        return (fn: (tx: object) => Promise<unknown>, ...rest: unknown[]) =>
          (
            target as {
              transaction: (
                f: (tx: object) => Promise<unknown>,
                ...r: unknown[]
              ) => Promise<unknown>;
            }
          ).transaction((tx) => fn(wrapTx(tx)), ...rest);
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as Database;
}

async function requestRow(orgId: string, requestId: string) {
  const rows = await listErasureRequests(workerDb, orgId, {
    includeTerminal: true,
    requestId,
  });
  return rows[0]!;
}

describe('2.7c-5 — solicitação durável (T1–T3)', () => {
  it('T1: acima do teto cria solicitação pending com contagens/jobs; nada é apagado', async () => {
    const { ctx, user } = await makeOrg();
    const s = await seedPerson(ctx, { whatsapp: '+5511987654321', externalId: 'CRM|42' });
    const out = await requestAsync(ctx, s.contactId);
    expect(out.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.counts.stagingRows).toBe(2);

    const row = await requestRow(ctx.organizationId, out.requestId);
    expect(row).toMatchObject({ status: 'pending', phase: 'suppressions', attempts: 0 });
    await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query(
        `select requested_by, reason_code, request_ref, purge_job_ids, counts
           from app.erasure_requests where id = $1`,
        [out.requestId],
      );
      expect(rows[0].requested_by).toBe(user.id);
      expect(rows[0].reason_code).toBe('titular_request');
      expect(rows[0].request_ref).toBe('req-async-1');
      expect(rows[0].purge_job_ids).toEqual([s.jobId]);
      expect(rows[0].counts.stagingRows).toBe(2);
      // Rollback integral da tentativa síncrona (teste existente continua):
      expect(await count(c, `select count(*)::int n from app.contacts`, [])).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
      expect(await count(c, `select count(*)::int n from app.import_rows`, [])).toBe(2);
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action='contact.erased'`,
          [],
        ),
      ).toBe(0);
      expect(await count(c, `select count(*)::int n from app.file_purge_intents`, [])).toBe(0);
    });
    // Descoberta do executor enxerga a org sem PII.
    const orgs = await listPendingErasureOrgs(workerDb);
    expect(orgs.some((o) => o.organizationId === ctx.organizationId)).toBe(true);
  });

  it('T2: dedupe — segunda chamada devolve erasure_async_pending com o mesmo requestId', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const first = await requestAsync(ctx, s.contactId);
    const second = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      { maxAffectedRowsOverride: 3 },
    );
    expect(second.status).toBe('erasure_async_pending');
    if (second.status === 'erasure_async_pending') {
      expect(second.requestId).toBe(first.requestId);
    }
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.erasure_requests`, [])).toBe(1);
    });
  });

  it('T3: falha na criação da solicitação lança — nunca requires_async silencioso', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    await expect(
      eraseContact(
        webDb,
        ctx,
        ring,
        { contactId: s.contactId, reasonCode: 'titular_request' },
        {
          maxAffectedRowsOverride: 3,
          beforeAsyncRequestCreate: async () => {
            throw new Error('falha forçada de criação');
          },
        },
      ),
    ).rejects.toThrow('falha forçada de criação');
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.erasure_requests`, [])).toBe(0);
      expect(await count(c, `select count(*)::int n from app.contacts`, [])).toBe(1);
    });
  });
});

describe('2.7c-5 — executor em fases (T4–T8, T11)', () => {
  it('T4: fase 1 cria blocks all/all, é idempotente e suprime consolidação', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx, { whatsapp: '+5511987654321', externalId: 'CRM|42' });
    const out = await requestAsync(ctx, s.contactId);
    const paused = await runProcess(ctx.organizationId, out.requestId, { maxPhaseCalls: 1 });
    expect(paused.outcome).toBe('paused');
    const row = await requestRow(ctx.organizationId, out.requestId);
    expect(row).toMatchObject({ status: 'processing', phase: 'staging', suppressionsEnsured: 3 });
    await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query(
        `select value_kind from app.suppression_entries
          where effect='block' and channel='all' and purpose='all' and reason='erasure'`,
      );
      expect(rows.map((r) => r.value_kind).sort()).toEqual(['email', 'external_ref', 'phone']);
    });
    // Gate anti-ressurreição enxerga os blocks antes de qualquer DELETE.
    const suppressed = await withTenant(workerDb, ctx.organizationId, (tx) =>
      isErasureSuppressed(tx, ctx.organizationId, ring, {
        emails: [s.email],
        phones: ['+5511987654321'],
        externalRefs: [{ dataSourceId: s.sourceId, externalId: 'CRM|42' }],
      }),
    );
    expect(suppressed).toBe(true);
    // Re-executar a fase 1 não duplica blocks.
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(`update app.erasure_requests set phase='suppressions' where id=$1`, [
        out.requestId,
      ]);
    });
    await runProcess(ctx.organizationId, out.requestId, { maxPhaseCalls: 1 });
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(3);
    });
  });

  it('T5: fases 2–4 em lotes apagam tudo; crash entre fases retoma sem duplicar', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx, {
      stagingRows: 25,
      dealsWithCompany: 3,
      dealsNoCompany: 2,
    });
    const out = await requestAsync(ctx, s.contactId);
    // Crash simulado após 2 chamadas de fase (suppressions + 1 lote staging).
    const paused = await runProcess(ctx.organizationId, out.requestId, {
      maxPhaseCalls: 2,
      limits: { batchSize: 10 },
    });
    expect(paused.outcome).toBe('paused');
    const mid = await requestRow(ctx.organizationId, out.requestId);
    expect(mid.status).toBe('processing');
    expect(mid.deletedCounts['stagingRows']).toBe(10);

    const done = await runProcess(ctx.organizationId, out.requestId, {
      limits: { batchSize: 10 },
    });
    expect(done.outcome).toBe('completed');
    const row = await requestRow(ctx.organizationId, out.requestId);
    expect(row.status).toBe('completed');
    expect(row.deletedCounts).toMatchObject({
      stagingRows: 25,
      dealsDetached: 3,
      dealsAnonymized: 2,
      channels: 1,
      permissions: 1,
      timelineEvents: 1,
      observations: 1,
    });
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.contacts`, [])).toBe(0);
      expect(await count(c, `select count(*)::int n from app.import_rows`, [])).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.deals where contact_id is not null`, []),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.deals where anonymized_by_erasure`, []),
      ).toBe(2);
      // Sem duplicação após a retomada.
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action='contact.erased'`,
          [],
        ),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(1);
    });
  });

  it('T6: dados novos na janela são apagados antes do fechamento (volta de closing)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);
    // Avança até closing (suppressions, staging, deals, records).
    await runProcess(ctx.organizationId, out.requestId, { maxPhaseCalls: 4 });
    expect((await requestRow(ctx.organizationId, out.requestId)).phase).toBe('closing');
    // Dado novo do titular durante a janela.
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `insert into app.timeline_events
           (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
         values ($1, $2, 'note', now(), 'csv_import', $3, 'novo')`,
        [ctx.organizationId, s.contactId, randomUUID()],
      );
      await c.query(
        `insert into app.import_rows
           (organization_id, import_job_id, row_number, raw, normalized, status, contact_id)
         values ($1, $2, 99, '{"email":"x"}'::jsonb, $3::jsonb, 'committed', $4)`,
        [
          ctx.organizationId,
          s.jobId,
          JSON.stringify({ kind: 'contacts', identity: { emails: [s.email], phones: [] } }),
          s.contactId,
        ],
      );
    });
    const diverged = await runProcess(ctx.organizationId, out.requestId);
    expect(diverged.outcome).toBe('closing_divergence');
    const mid = await requestRow(ctx.organizationId, out.requestId);
    expect(mid).toMatchObject({ status: 'pending', phase: 'suppressions', closingRounds: 1 });
    const done = await runProcess(ctx.organizationId, out.requestId);
    expect(done.outcome).toBe('completed');
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.contacts`, [])).toBe(0);
      expect(await count(c, `select count(*)::int n from app.timeline_events`, [])).toBe(0);
      expect(await count(c, `select count(*)::int n from app.import_rows`, [])).toBe(0);
    });
  });

  it('T6b: 3 voltas de closing → failed/closing_divergence, sem retry; CLI recoloca', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);
    const insertEvent = async () => {
      await withOrg(ctx.organizationId, async (c) => {
        await c.query(
          `insert into app.timeline_events
             (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
           values ($1, $2, 'note', now(), 'csv_import', $3, 'novo')`,
          [ctx.organizationId, s.contactId, randomUUID()],
        );
      });
    };
    const untilClosing = async () => {
      for (let i = 0; i < 20; i++) {
        const row = await requestRow(ctx.organizationId, out.requestId);
        if (row.phase === 'closing' || row.status === 'failed') return row;
        await runProcess(ctx.organizationId, out.requestId, { maxPhaseCalls: 1 });
      }
      throw new Error('não chegou a closing');
    };
    for (let round = 1; round <= 3; round++) {
      await untilClosing();
      await insertEvent();
      const r = await runProcess(ctx.organizationId, out.requestId, { maxPhaseCalls: 1 });
      if (round < 3) expect(r.outcome).toBe('closing_divergence');
      else expect(r.outcome).toBe('failed');
    }
    const failed = await requestRow(ctx.organizationId, out.requestId);
    expect(failed).toMatchObject({
      status: 'failed',
      lastError: 'closing_divergence',
      closingRounds: 3,
    });
    // Não é retentada automaticamente: o tick pode processar outras
    // solicitações pendentes de testes anteriores, mas esta permanece
    // failed, sem nova tentativa.
    await runErasureAsyncTick(workerDb, { keyring: ring });
    expect(await requestRow(ctx.organizationId, out.requestId)).toMatchObject({
      status: 'failed',
      lastError: 'closing_divergence',
      closingRounds: 3,
    });
    // Intervenção manual recoloca em pending e o executor completa.
    expect(await requeueFailedErasureRequest(workerDb, ctx.organizationId, out.requestId)).toBe(
      'requeued',
    );
    const done = await runProcess(ctx.organizationId, out.requestId);
    expect(done.outcome).toBe('completed');
  });

  it('T7: fechamento atômico — evento system + intenções + M7 quieto + identidades limpas', async () => {
    const { ctx, user } = await makeOrg();
    const s = await seedPerson(ctx, { withFile: true });
    const out = await requestAsync(ctx, s.contactId);
    const done = await runProcess(ctx.organizationId, out.requestId);
    expect(done.outcome).toBe('completed');
    await withOrg(ctx.organizationId, async (c) => {
      const { rows: audit } = await c.query(
        `select actor_type, actor_id, metadata from app.audit_log where action='contact.erased'`,
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].actor_type).toBe('system');
      expect(audit[0].actor_id).toBeNull();
      expect(audit[0].metadata).toMatchObject({
        reasonCode: 'titular_request',
        requestRef: 'req-async-1',
        requestedBy: user.id,
        asyncRequestId: out.requestId,
        suppressionsEnsured: 1,
      });
      expect(audit[0].metadata.counts.stagingRows).toBe(2);
      expect(JSON.stringify(audit[0].metadata)).not.toContain(s.email);
      const { rows: intents } = await c.query(
        `select source, status from app.file_purge_intents where erased_contact_id=$1`,
        [s.contactId],
      );
      expect(intents).toHaveLength(1);
      expect(intents[0].source).toBe('erasure');
      const { rows: req } = await c.query(
        `select status, identities, completed_at from app.erasure_requests where id=$1`,
        [out.requestId],
      );
      expect(req[0].status).toBe('completed');
      expect(req[0].identities).toEqual({});
      expect(req[0].completed_at).not.toBeNull();
    });
    expect(await findErasedContactsWithoutIntent(workerDb, ctx.organizationId)).toEqual([]);
    // Repetir a exclusão encontra contact_not_found (D-8).
    const again = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(again.status).toBe('contact_not_found');
  });

  it('T8: S1 expurga job terminal; não-terminal fica pending e o varredor drena', async () => {
    const { ctx } = await makeOrg();
    const terminal = await seedPerson(ctx, { withFile: true });
    const out1 = await requestAsync(ctx, terminal.contactId);
    const done1 = await runProcess(ctx.organizationId, out1.requestId);
    expect(done1.outcome).toBe('completed');
    expect(done1.filePurge).toBe('completed');
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.import_files`, [])).toBe(0);
      const { rows } = await c.query(`select status from app.file_purge_intents`);
      expect(rows[0].status).toBe('completed');
    });

    const ctx2 = (await makeOrg()).ctx;
    const pending = await seedPerson(ctx2, { withFile: true, jobStatus: 'uploading' });
    const out2 = await requestAsync(ctx2, pending.contactId);
    const done2 = await runProcess(ctx2.organizationId, out2.requestId);
    expect(done2.outcome).toBe('completed');
    expect(done2.filePurge).toBe('pending');
    // Job conclui; o varredor B1 drena a intenção (M1 a cobre até lá).
    await withOrg(ctx2.organizationId, async (c) => {
      await c.query(
        `update app.import_jobs set status='completed', completed_at=now() where id=$1`,
        [pending.jobId],
      );
    });
    const sweep = await sweepPendingPurges(workerDb, ctx2.organizationId, {});
    expect(sweep.purged).toBe(1);
    await withOrg(ctx2.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.import_files`, [])).toBe(0);
    });
  });

  it('L-1 (SLOP-02.1): S1 assíncrono registra import.erasure_purged com ator system e metadados V4', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx, { withFile: true });
    const out = await requestAsync(ctx, s.contactId);
    const done = await runProcess(ctx.organizationId, out.requestId);
    expect(done.outcome).toBe('completed');
    expect(done.filePurge).toBe('completed');
    await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query(
        `select actor_type, actor_id, entity_type, metadata
           from app.audit_log
          where action = 'import.erasure_purged' and entity_id = $1`,
        [s.jobId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].actor_type).toBe('system');
      expect(rows[0].actor_id).toBeNull();
      expect(rows[0].entity_type).toBe('import_job');
      const metadata = rows[0].metadata as Record<string, unknown>;
      expect(Object.keys(metadata).sort()).toEqual(
        [
          'filesDeleted',
          'rowsDeleted',
          'intentsCompleted',
          'intentsNotApplicable',
          'purgedAt',
          'preserved',
          'justification',
        ].sort(),
      );
      expect(metadata['preserved']).toEqual([
        'import_jobs',
        'import_declarations',
        'permission_attestations',
        'audit_log',
        'canonicals',
        'idempotency_keys',
      ]);
      expect(typeof metadata['justification']).toBe('string');
      expect(metadata['intentsCompleted']).toBe(1);
    });
  });

  it('L-2 (SLOP-02.1): falha do S1 é absorvida pelo wrapper — log, not_applicable, solicitação completa', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx, { withFile: true });
    const out = await requestAsync(ctx, s.contactId);
    // Ponto de entrada público (processErasureRequest) com o Database
    // envolto em teste: só as consultas TS a file_purge_intents falham —
    // são exclusivas do S1 pós-fechamento (consulta inicial e agregado);
    // as fases chamam funções SQL e não passam por esse texto. Nenhum
    // hook/export novo em produção.
    const failingDb = dbFailingPurgeIntents(workerDb);
    const logs: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      try {
        logs.push(JSON.parse(String(args[0])) as Record<string, unknown>);
      } catch {
        /* log não-JSON de outro caminho: ignora */
      }
    });
    let done: Awaited<ReturnType<typeof processErasureRequest>>;
    try {
      done = await processErasureRequest(failingDb, ctx.organizationId, out.requestId, {
        keyring: ring,
      });
    } finally {
      spy.mockRestore();
    }
    // Absorção: a solicitação conclui; o agregado ilegível vira
    // not_applicable, como sempre.
    expect(done.outcome).toBe('completed');
    expect(done.filePurge).toBe('not_applicable');
    const failed = logs.filter((l) => l['event'] === 'erasure_async_synchronous_purge_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      organizationId: ctx.organizationId,
      erasedContactId: s.contactId,
      code: '57014',
    });
    const completed = logs.filter((l) => l['event'] === 'erasure_async_request_completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ filePurge: 'not_applicable' });
    // A intenção continua pending para o varredor B1 (recuperação durável).
    await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query(`select status from app.file_purge_intents`);
      expect(rows[0].status).toBe('pending');
    });
  });

  it('T11: processing retomado pelo próximo tique; job pg-boss failed não bloqueia', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);
    await runProcess(ctx.organizationId, out.requestId, { maxPhaseCalls: 1 });
    expect((await requestRow(ctx.organizationId, out.requestId)).status).toBe('processing');
    await migrator.query(
      `insert into pgboss.job (name, data, state, created_on, started_on, completed_on, output)
       values ('retorna-erasure-async', '{}'::jsonb, 'failed', now(), now(), now(),
               '{"error":"boom"}'::jsonb)`,
    );
    const tick = await runErasureAsyncTick(workerDb, { keyring: ring });
    expect(tick.completed).toBe(1);
    expect((await requestRow(ctx.organizationId, out.requestId)).status).toBe('completed');
  });

  it('erro transitório de fase: attempts+1, last_error só código, volta a pending', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);
    // statement_timeout de 1ms força 57014 na fase.
    const r = await runProcess(ctx.organizationId, out.requestId, {
      limits: { perPhaseStatementTimeoutMs: 1 },
    });
    expect(r.outcome).toBe('error');
    const row = await requestRow(ctx.organizationId, out.requestId);
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.lastError).toMatch(/^[0-9A-Z]{5}$/);
    // Próximo tique, sem o timeout forçado, completa.
    expect((await runProcess(ctx.organizationId, out.requestId)).outcome).toBe('completed');
  });
});

describe('2.7c-5 — M8 e tenancy/privilégios (T9–T10)', () => {
  it('T9: M8 breach com solicitação envelhecida; quieto após conclusão', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `update app.erasure_requests set created_at = now() - interval '31 minutes' where id=$1`,
        [out.requestId],
      );
    });
    const opts = {
      maxPendingAgeMinutes: 30,
      maxNoSuccessMinutes: 15,
      maxHeartbeatAgeSeconds: 90,
      skewWindowMinutes: 60,
      maxErasureRequestAgeMinutes: 30,
      dryRun: true,
      appEnv: 'test',
    };
    const breach = await runMonitorCheck(monitorDb, opts);
    expect(breach.checks!.m8.status).toBe('breach');
    expect(breach.checks!.m8.pendingCount).toBeGreaterThanOrEqual(1);
    expect(breach.checks!.m8.oldestAgeMs).toBeGreaterThan(30 * 60_000);

    await runProcess(ctx.organizationId, out.requestId);
    const quiet = await runMonitorCheck(monitorDb, opts);
    expect(quiet.checks!.m8.status).toBe('ok');
    expect(quiet.checks!.m8.pendingCount).toBe(0);
  });

  it('T10: worker não cria solicitação nem apaga contato; outra org é invisível', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const s = await seedPerson(a.ctx);
    const out = await requestAsync(a.ctx, s.contactId);

    const worker = new pg.Client({ connectionString: process.env['DATABASE_URL_WORKER']! });
    const app = new pg.Client({ connectionString: urls.app });
    const monitor = new pg.Client({ connectionString: urls.monitor });
    await Promise.all([worker.connect(), app.connect(), monitor.connect()]);
    try {
      const denied = async (fn: () => Promise<unknown>) => {
        await expect(fn()).rejects.toMatchObject({ code: '42501' });
      };
      await worker.query(`select set_config('app.organization_id', $1, false)`, [
        a.ctx.organizationId,
      ]);
      // Sem INSERT: o worker nunca cria solicitação.
      await denied(() =>
        worker.query(
          `insert into app.erasure_requests
             (organization_id, contact_id, requested_by, reason_code, counts)
           values ($1, $2, $3, 'titular_request', '{}'::jsonb)`,
          [a.ctx.organizationId, s.contactId, a.user.id],
        ),
      );
      // Sem DELETE direto em contatos (fronteira única preservada).
      await denied(() => worker.query(`delete from app.contacts where id=$1`, [s.contactId]));
      // UPDATE só nas colunas de estado.
      await denied(() =>
        worker.query(`update app.erasure_requests set contact_id=$2 where id=$1`, [
          out.requestId,
          randomUUID(),
        ]),
      );
      // Solicitação de outra org: invisível e indistinguível de inexistente.
      await worker.query(`select set_config('app.organization_id', $1, false)`, [
        b.ctx.organizationId,
      ]);
      const seen = await worker.query(`select id from app.erasure_requests where id=$1`, [
        out.requestId,
      ]);
      expect(seen.rowCount).toBe(0);
      const refused = await worker.query<{ outcome: { outcome: string } }>(
        `select app.async_erasure_suppressions($1) as outcome`,
        [out.requestId],
      );
      expect(refused.rows[0]!.outcome.outcome).toBe('refused_request_not_found');
      // App não atualiza a solicitação (progresso é do worker).
      await app.query(`select set_config('app.organization_id', $1, false)`, [
        a.ctx.organizationId,
      ]);
      await app.query(`select set_config('app.user_id', $1, false)`, [a.user.id]);
      await denied(() =>
        app.query(`update app.erasure_requests set status='completed' where id=$1`, [
          out.requestId,
        ]),
      );
      // Monitor: só (status, created_at).
      const m8 = await monitor.query(
        `select min(created_at) as oldest, count(*)::int as n from app.erasure_requests
          where status in ('pending','processing')`,
      );
      expect(m8.rows[0].n).toBeGreaterThanOrEqual(1);
      await denied(() => monitor.query(`select contact_id from app.erasure_requests`));
      await denied(() => monitor.query(`select identities from app.erasure_requests`));
    } finally {
      await Promise.allSettled([worker.end(), app.end(), monitor.end()]);
    }
  });
});

describe('2.7c-5 — regressões das auditorias da PR #29 (A-1/A-1b + guarda)', () => {
  /** Semeia uma cadeia supersedes de permissões num canal/finalidade. */
  async function seedPermissionChain(
    orgId: string,
    channelId: string,
    channel: string,
    purpose: string,
    length: number,
    rootId: string | null = null,
  ): Promise<void> {
    await withOrg(orgId, async (c) => {
      let prev = rootId;
      for (let i = 0; i < length; i++) {
        const { rows } = await c.query<{ id: string }>(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
              source, evidence, captured_at, supersedes_id)
           values ($1, $2, $3, $4, 'consent', 'granted', 'csv_import',
                   '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z', $5)
           returning id`,
          [orgId, channelId, channel, purpose, prev],
        );
        prev = rows[0]!.id;
      }
    });
  }

  it('A-1: cadeias supersedes acima do lote completam (folha→raiz), contagens exatas', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx, { whatsapp: '+5511987654321' });
    // seedPerson: canal email + 1 permissão (raiz commercial) + canal whatsapp.
    const { emailChannelId, rootPermissionId, whatsappChannelId } = await withOrg(
      ctx.organizationId,
      async (c) => {
        const { rows: ch } = await c.query<{ id: string; channel: string }>(
          `select id, channel from app.contact_channels where contact_id=$1`,
          [s.contactId],
        );
        const email = ch.find((r) => r.channel === 'email')!;
        const whatsapp = ch.find((r) => r.channel === 'whatsapp')!;
        const { rows: root } = await c.query<{ id: string }>(
          `select id from app.communication_permissions where contact_channel_id=$1`,
          [email.id],
        );
        return {
          emailChannelId: email.id,
          rootPermissionId: root[0]!.id,
          whatsappChannelId: whatsapp.id,
        };
      },
    );
    // Cadeias: email/commercial 1+4=5, email/service 3, whatsapp/commercial 4,
    // whatsapp/service 2 → 14 permissões em 2 canais, lote de 2 corta cadeias.
    await seedPermissionChain(
      ctx.organizationId,
      emailChannelId,
      'email',
      'commercial_reactivation',
      4,
      rootPermissionId,
    );
    await seedPermissionChain(ctx.organizationId, emailChannelId, 'email', 'service_followup', 3);
    await seedPermissionChain(
      ctx.organizationId,
      whatsappChannelId,
      'whatsapp',
      'commercial_reactivation',
      4,
    );
    await seedPermissionChain(
      ctx.organizationId,
      whatsappChannelId,
      'whatsapp',
      'service_followup',
      2,
    );

    const out = await requestAsync(ctx, s.contactId);
    const done = await runProcess(ctx.organizationId, out.requestId, {
      limits: { batchSize: 2 },
    });
    expect(done.outcome).toBe('completed');
    const row = await requestRow(ctx.organizationId, out.requestId);
    expect(row.deletedCounts).toMatchObject({
      permissions: 14,
      channels: 2,
      timelineEvents: 1,
      observations: 1,
      stagingRows: 2,
    });
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.communication_permissions`, [])).toBe(
        0,
      );
      expect(await count(c, `select count(*)::int n from app.contact_channels`, [])).toBe(0);
      const { rows: audit } = await c.query(
        `select metadata from app.audit_log where action='contact.erased'`,
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].metadata.counts).toMatchObject({ permissions: 14, channels: 2 });
    });
  });

  it('A-1b: canais/permissões acima do lote não subcontam via CASCADE', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    // Segunda finalidade no mesmo canal: 2 permissões, 1 canal, lote 1 —
    // apagar o canal com permissão restante mataria a outra por CASCADE
    // sem contar (deleted_counts e evento subcontariam).
    const emailChannelId = await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `select id from app.contact_channels where contact_id=$1`,
        [s.contactId],
      );
      return rows[0]!.id;
    });
    await seedPermissionChain(ctx.organizationId, emailChannelId, 'email', 'service_followup', 1);

    const out = await requestAsync(ctx, s.contactId);
    const done = await runProcess(ctx.organizationId, out.requestId, {
      limits: { batchSize: 1 },
    });
    expect(done.outcome).toBe('completed');
    const row = await requestRow(ctx.organizationId, out.requestId);
    expect(row.deletedCounts).toMatchObject({ permissions: 2, channels: 1 });
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.communication_permissions`, [])).toBe(
        0,
      );
      const { rows: audit } = await c.query(
        `select metadata from app.audit_log where action='contact.erased'`,
      );
      expect(audit[0].metadata.counts).toMatchObject({ permissions: 2, channels: 1 });
    });
  });

  it('guarda do status: worker não conclui/falha nem pula fase por SQL direto', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);

    const worker = new pg.Client({ connectionString: process.env['DATABASE_URL_WORKER']! });
    await worker.connect();
    try {
      const denied = async (fn: () => Promise<unknown>) => {
        await expect(fn()).rejects.toMatchObject({ code: '42501' });
      };
      await worker.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      // Esconder do M8 concluindo/falhando sem apagar: recusado.
      await denied(() =>
        worker.query(`update app.erasure_requests set status='completed' where id=$1`, [
          out.requestId,
        ]),
      );
      await denied(() =>
        worker.query(`update app.erasure_requests set status='failed' where id=$1`, [
          out.requestId,
        ]),
      );
      // Pular fase / forjar contagens / carimbar conclusão: sem grant.
      await denied(() =>
        worker.query(`update app.erasure_requests set phase='closing' where id=$1`, [
          out.requestId,
        ]),
      );
      await denied(() =>
        worker.query(
          `update app.erasure_requests set deleted_counts='{"permissions":999}'::jsonb where id=$1`,
          [out.requestId],
        ),
      );
      await denied(() =>
        worker.query(`update app.erasure_requests set suppressions_ensured=999 where id=$1`, [
          out.requestId,
        ]),
      );
      await denied(() =>
        worker.query(`update app.erasure_requests set completed_at=now() where id=$1`, [
          out.requestId,
        ]),
      );
      // Registro de erro transitório (pending→pending) segue permitido.
      await worker.query(
        `update app.erasure_requests
            set attempts = attempts + 1, last_error = '57014', status = 'pending',
                updated_at = now()
          where id=$1`,
        [out.requestId],
      );
      expect(await requestRow(ctx.organizationId, out.requestId)).toMatchObject({
        status: 'pending',
        attempts: 1,
      });

      // Avança uma fase (transição legítima via função controlada) e
      // devolve a pending por SQL direto (processing→pending permitido).
      await runProcess(ctx.organizationId, out.requestId, { maxPhaseCalls: 1 });
      expect((await requestRow(ctx.organizationId, out.requestId)).status).toBe('processing');
      await worker.query(`update app.erasure_requests set status='pending' where id=$1`, [
        out.requestId,
      ]);
      await denied(() =>
        worker.query(`update app.erasure_requests set status='completed' where id=$1`, [
          out.requestId,
        ]),
      );
    } finally {
      await worker.end();
    }

    // Executor completa pelas funções controladas.
    expect((await runProcess(ctx.organizationId, out.requestId)).outcome).toBe('completed');

    // Requeue manual: failed→pending direto é recusado; via função, ok.
    const s2 = await seedPerson(ctx, { email: `outro-${randomUUID().slice(0, 8)}@x.com` });
    const out2 = await requestAsync(ctx, s2.contactId);
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `update app.erasure_requests
            set status='failed', last_error='closing_divergence', completed_at=now()
          where id=$1`,
        [out2.requestId],
      );
      await c.query(`select app.refresh_pending_erasure_org()`);
    });
    const worker2 = new pg.Client({ connectionString: process.env['DATABASE_URL_WORKER']! });
    await worker2.connect();
    try {
      await worker2.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      await expect(
        worker2.query(`update app.erasure_requests set status='pending' where id=$1`, [
          out2.requestId,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await worker2.end();
    }
    expect(await requeueFailedErasureRequest(workerDb, ctx.organizationId, out2.requestId)).toBe(
      'requeued',
    );
    expect((await runProcess(ctx.organizationId, out2.requestId)).outcome).toBe('completed');
  });
});

describe('2.7c-5 — CLI manual', () => {
  async function runCli(args: string[]) {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      APP_ENV: 'test',
      SUPPRESSION_HMAC_KEYS: `v1:${K1}`,
      SUPPRESSION_HMAC_CURRENT_VERSION: 'v1',
    };
    try {
      const { stdout, stderr } = await execFileAsync(tsx, ['scripts/erasure-async.ts', ...args], {
        cwd: join(repoRoot, 'packages/core'),
        env,
        timeout: 60_000,
      });
      return { code: 0, stdout, stderr };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string };
      return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
  }

  it('dry-run lista sem executar; execução completa; sem --org falha fechado', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);

    const dry = await runCli(['--org', ctx.organizationId, '--dry-run']);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain(out.requestId);
    expect((await requestRow(ctx.organizationId, out.requestId)).status).toBe('pending');

    const noOrg = await runCli(['--dry-run']);
    expect(noOrg.code).toBe(1);

    const run = await runCli(['--org', ctx.organizationId, '--request', out.requestId]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('"completed":1');
    expect((await requestRow(ctx.organizationId, out.requestId)).status).toBe('completed');
  });

  it('--requeue-failed recoloca failed em pending (dry-run não altera)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx);
    const out = await requestAsync(ctx, s.contactId);
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `update app.erasure_requests
            set status='failed', last_error='closing_divergence', completed_at=now()
          where id=$1`,
        [out.requestId],
      );
      await c.query(`select app.refresh_pending_erasure_org()`);
    });
    const dry = await runCli([
      '--org',
      ctx.organizationId,
      '--request',
      out.requestId,
      '--requeue-failed',
      '--dry-run',
    ]);
    expect(dry.code).toBe(0);
    expect((await requestRow(ctx.organizationId, out.requestId)).status).toBe('failed');
    const run = await runCli([
      '--org',
      ctx.organizationId,
      '--request',
      out.requestId,
      '--requeue-failed',
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('"requeued":true');
    expect((await requestRow(ctx.organizationId, out.requestId)).status).toBe('pending');
  });
});
