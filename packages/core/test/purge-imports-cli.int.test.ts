import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember, withTenant } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { publicKeyFromSeed } from '../src/policy';
import { urls } from './env';

/**
 * Etapa 2.7c-3, B1/X1: testes funcionais do manual X1 (§11.7 X1-F1–F11) por
 * subprocesso — o CLI é executado de verdade (`tsx scripts/purge-imports.ts`),
 * com o mesmo ambiente de um operador. Inclui o CLI de reconciliação do
 * registro (§5.6.3-C).
 *
 * Fixtures enxutas (mesmo padrão de file-purge-sweep.int.test.ts): o CLI
 * só precisa de jobs terminais + intenções `pending` inseridas direto.
 */

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, '..', '..', '..');
const tsx = join(repoRoot, 'node_modules', '.bin', 'tsx');
const execFileAsync = promisify(execFile);

const webDb = createDatabase(urls.app, 'test-x1-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-x1-worker');
const migrator = new pg.Pool({ connectionString: urls.migrator });

const K1 = Buffer.alloc(32, 41).toString('base64');
const ring = parseSuppressionKeyring(`v1:${K1}`, 'v1');
void ring;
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
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(
  script: string,
  args: string[],
  envOverride: Record<string, string | undefined> = {},
): Promise<CliResult> {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const [k, v] of Object.entries(envOverride)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  try {
    const { stdout, stderr } = await execFileAsync(tsx, [script, ...args], {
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

const runPurge = (args: string[], env: Record<string, string | undefined> = {}) =>
  runCli('scripts/purge-imports.ts', args, env);
const runReconcile = (args: string[], env: Record<string, string | undefined> = {}) =>
  runCli('scripts/reconcile-pending-purge-orgs.ts', args, env);

function parseSummary(stdout: string) {
  // O stdout mistura logs JSON do varredor (file_purge_job_purged, que
  // também carrega `executor: 'manual'`) com o resumo §9.3: o resumo é a
  // linha com `executor: 'manual'` E `jobsAttempted`.
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj['executor'] === 'manual' && typeof obj['jobsAttempted'] === 'number') return obj;
    } catch {
      // linha JSON parcial — ignora.
    }
  }
  throw new Error(`resumo JSON não encontrado em stdout (saída: ${stdout.slice(0, 400)})`);
}

let seq = 0;
let rowSeq = 0;

async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `x1-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org X1 ${seq}`, timezone: 'America/Sao_Paulo' },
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

async function seedJob(
  ctx: { organizationId: string; userId: string },
  opts: {
    status?: string;
    completedAt?: string | null;
    files?: number;
    rows?: number;
    staging?: boolean;
  } = {},
): Promise<{ jobId: string; contactId: string }> {
  const files = opts.files ?? 2;
  const rows = opts.rows ?? 2;
  const contactId = randomUUID();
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
  await withTenant(webDb, ctx.organizationId, async (tx) => {
    for (let part = 1; part <= files; part++) {
      const content = Buffer.from(`parte ${part} do job ${jobId}\n`);
      await tx.execute(sql`
        insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
        values (${ctx.organizationId}, ${jobId}, ${part}, ${content}, ${content.length})`);
    }
  });
  await withTenant(workerDb, ctx.organizationId, async (tx) => {
    if (opts.staging ?? true) {
      await tx.execute(sql`
        insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
        values (${ctx.organizationId}, ${jobId}, 1, '{"nome":"A"}'::jsonb, '{}'::jsonb, 'committed')`);
      await tx.execute(sql`
        insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
        values (${ctx.organizationId}, ${jobId}, 2, '{"nome":"B"}'::jsonb, '{}'::jsonb, 'invalid')`);
    }
    for (let i = 0; i < rows; i++) {
      rowSeq++;
      await tx.execute(sql`
        insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
        values (${ctx.organizationId}, ${jobId}, ${1000 + rowSeq}, '{"nome":"Extra"}'::jsonb, '{}'::jsonb, 'committed')`);
    }
    await tx.execute(sql`
      update app.import_jobs
         set status = ${opts.status ?? 'completed'},
             completed_at = ${'completedAt' in opts ? opts.completedAt : new Date().toISOString()},
             updated_at = now()
       where id = ${jobId}`);
  });
  return { jobId, contactId };
}

async function insertIntent(
  ctx: { organizationId: string; userId: string },
  jobId: string,
  contactId: string,
): Promise<string> {
  const r = (await withTenant(
    webDb,
    ctx.organizationId,
    (tx) =>
      tx.execute(sql`
      insert into app.file_purge_intents
        (organization_id, import_job_id, erased_contact_id, request_ref, source,
         staging_rows_matched, files_present)
      values (${ctx.organizationId}, ${jobId}, ${contactId}, ${`req-${randomUUID()}`},
              'erasure', 1, 1)
      returning id`) as Promise<{ rows: { id: string }[] }>,
    { userId: ctx.userId },
  )) as { rows: { id: string }[] };
  return r.rows[0]!.id;
}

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

async function getIntentStatus(orgId: string, jobId: string) {
  return withOrg(orgId, async (c) => {
    const { rows } = await c.query<{ status: string }>(
      `select status from app.file_purge_intents where import_job_id = $1`,
      [jobId],
    );
    return rows.map((r) => r.status);
  });
}

async function getIntentCounts(orgId: string, jobId: string) {
  return withOrg(orgId, async (c) => {
    const { rows } = await c.query(
      `select status, completed_files_deleted as "filesDeleted",
              completed_rows_deleted as "rowsDeleted"
         from app.file_purge_intents where import_job_id = $1`,
      [jobId],
    );
    return rows as { status: string; filesDeleted: number; rowsDeleted: number }[];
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

describe('X1 — funcionais do manual (§11.7)', () => {
  it('X1-F1: --erasure-pending expurga terminal, com resumo JSON §9.3', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId]);
    expect(r.code).toBe(0);
    const summary = parseSummary(r.stdout);
    expect(summary).toMatchObject({
      executor: 'manual',
      organizationId: ctx.organizationId,
      dryRun: false,
      purged: 1,
      jobsAttempted: 1,
      errors: 0,
    });
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
    expect(await getIntentStatus(ctx.organizationId, s.jobId)).toEqual(['completed']);
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('X1-F2: not_applicable para job já expurgado', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, { files: 0, rows: 0, staging: false });
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId]);
    expect(r.code).toBe(0);
    const summary = parseSummary(r.stdout);
    expect(summary.purged).toBe(1);
    const counts = await getIntentCounts(ctx.organizationId, s.jobId);
    expect(counts).toEqual([{ status: 'not_applicable', filesDeleted: 0, rowsDeleted: 0 }]);
  });

  it('X1-F3: só partes para job sem staging', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, { files: 2, rows: 0, staging: false });
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId]);
    expect(r.code).toBe(0);
    expect(parseSummary(r.stdout).purged).toBe(1);
    const counts = await getIntentCounts(ctx.organizationId, s.jobId);
    expect(counts).toEqual([{ status: 'completed', filesDeleted: 2, rowsDeleted: 0 }]);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 0, rows: 0 });
  });

  it('X1-F4: reexecução é no-op', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const first = await runPurge(['--erasure-pending', '--org', ctx.organizationId]);
    expect(first.code).toBe(0);
    expect(parseSummary(first.stdout).purged).toBe(1);
    const second = await runPurge(['--erasure-pending', '--org', ctx.organizationId]);
    expect(second.code).toBe(0);
    expect(parseSummary(second.stdout)).toMatchObject({ jobsAttempted: 0, purged: 0 });
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(1);
  });

  it('X1-F5: sem --org, falha fechada antes de expurgar', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/--org/);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 2, rows: 4 });
    expect(await getIntentStatus(ctx.organizationId, s.jobId)).toEqual(['pending']);
  });

  it('X1-F6: sem credencial worker, falha fechada antes de expurgar', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId], {
      DATABASE_URL_WORKER: undefined,
    });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/DATABASE_URL_WORKER/);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 2, rows: 4 });
    expect(await getIntentStatus(ctx.organizationId, s.jobId)).toEqual(['pending']);
  });

  it('X1-F7: --job limita a um job', async () => {
    const { ctx } = await makeOrg();
    const a = await seedJob(ctx, {});
    const b = await seedJob(ctx, {});
    await insertIntent(ctx, a.jobId, a.contactId);
    await insertIntent(ctx, b.jobId, b.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId, '--job', a.jobId]);
    expect(r.code).toBe(0);
    expect(parseSummary(r.stdout).purged).toBe(1);
    expect(await getIntentStatus(ctx.organizationId, a.jobId)).toEqual(['completed']);
    expect(await getIntentStatus(ctx.organizationId, b.jobId)).toEqual(['pending']);
    expect(await countJobData(ctx.organizationId, b.jobId)).toEqual({ files: 2, rows: 4 });
  });

  it('X1-F8: --dry-run lista sem executar', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId, '--dry-run']);
    expect(r.code).toBe(0);
    const summary = parseSummary(r.stdout);
    expect(summary.dryRun).toBe(true);
    expect(summary.purged).toBe(0);
    expect(summary.jobsAttempted).toBe(1);
    expect(r.stdout).toContain(s.jobId);
    expect(await countJobData(ctx.organizationId, s.jobId)).toEqual({ files: 2, rows: 4 });
    expect(await getIntentStatus(ctx.organizationId, s.jobId)).toEqual(['pending']);
    expect(await countAudit(ctx.organizationId, s.jobId, 'import.erasure_purged')).toBe(0);
  });

  it('X1-F9: não-terminal pulado', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, { status: 'processing', completedAt: null });
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId]);
    expect(r.code).toBe(0);
    expect(parseSummary(r.stdout)).toMatchObject({ skippedNonTerminal: 1, purged: 0 });
    expect(await getIntentStatus(ctx.organizationId, s.jobId)).toEqual(['pending']);
  });

  it('X1-F10: isolamento por org + auditoria sem PII', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const sa = await seedJob(a.ctx, {});
    const sb = await seedJob(b.ctx, {});
    await insertIntent(a.ctx, sa.jobId, sa.contactId);
    await insertIntent(b.ctx, sb.jobId, sb.contactId);
    const r = await runPurge(['--erasure-pending', '--org', a.ctx.organizationId]);
    expect(r.code).toBe(0);
    expect(parseSummary(r.stdout).purged).toBe(1);
    expect(await getIntentStatus(a.ctx.organizationId, sa.jobId)).toEqual(['completed']);
    expect(await getIntentStatus(b.ctx.organizationId, sb.jobId)).toEqual(['pending']);
    expect(await countJobData(b.ctx.organizationId, sb.jobId)).toEqual({ files: 2, rows: 4 });
    // O resumo não vaza PII (e-mail, nome) nem identificadores de contato.
    expect(r.stdout).not.toMatch(/@/);
    expect(r.stdout).not.toContain(sa.contactId);
    expect(r.stdout).not.toContain(sb.contactId);
  });

  it('X1-F11: --limit respeitado (os mais antigos primeiro)', async () => {
    const { ctx } = await makeOrg();
    const jobs = [];
    for (let i = 0; i < 3; i++) {
      const s = await seedJob(ctx, {});
      await insertIntent(ctx, s.jobId, s.contactId);
      jobs.push(s);
    }
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId, '--limit', '2']);
    expect(r.code).toBe(0);
    expect(parseSummary(r.stdout).purged).toBe(2);
    expect(await getIntentStatus(ctx.organizationId, jobs[0]!.jobId)).toEqual(['completed']);
    expect(await getIntentStatus(ctx.organizationId, jobs[1]!.jobId)).toEqual(['completed']);
    expect(await getIntentStatus(ctx.organizationId, jobs[2]!.jobId)).toEqual(['pending']);
  });

  it('X1 — o CLI de expurgo usa só a conexão worker (nunca o migrador)', async () => {
    const source = readFileSync(join(repoRoot, 'packages/core/scripts/purge-imports.ts'), 'utf8');
    const erasureFn = source.slice(
      source.indexOf('async function runErasurePending'),
      source.indexOf('async function runRetention'),
    );
    expect(erasureFn.length).toBeGreaterThan(0);
    expect(erasureFn).not.toMatch(/migratorEnvSchema|DATABASE_URL_MIGRATOR/);
    expect(erasureFn).toMatch(/workerOnlyEnvSchema/);
    // Comportamento: sem DATABASE_URL/DATABASE_URL_APP no ambiente, funciona.
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    const r = await runPurge(['--erasure-pending', '--org', ctx.organizationId], {
      DATABASE_URL: undefined,
      DATABASE_URL_APP: undefined,
      DATABASE_URL_MIGRATOR: undefined,
    });
    expect(r.code).toBe(0);
    expect(parseSummary(r.stdout).purged).toBe(1);
  });
});

describe('X1 — CLI de reconciliação do registro (§5.6.3-C)', () => {
  it('em sincronia sai 0; fora de sincronia --dry-run sai 1; sem --dry-run restaura e sai 0', async () => {
    const { ctx } = await makeOrg();
    const s = await seedJob(ctx, {});
    await insertIntent(ctx, s.jobId, s.contactId);
    // Popula o registro via manutenção (como W1 faria).
    await withTenant(webDb, ctx.organizationId, async (tx) => {
      await tx.execute(sql`select app.refresh_pending_purge_org()`);
    });
    expect((await registryRow(ctx.organizationId))?.pendingJobs).toBe(1);
    const ok = await runReconcile(['--org', ctx.organizationId]);
    expect(ok.code).toBe(0);
    // Escrita perdida: apaga a linha do registro.
    const c = await migrator.connect();
    try {
      await c.query(`delete from ops.pending_purge_orgs where organization_id = $1`, [
        ctx.organizationId,
      ]);
    } finally {
      c.release();
    }
    expect(await registryRow(ctx.organizationId)).toBeNull();
    const dry = await runReconcile(['--org', ctx.organizationId, '--dry-run']);
    expect(dry.code).toBe(1);
    expect(await registryRow(ctx.organizationId)).toBeNull();
    const fixed = await runReconcile(['--org', ctx.organizationId]);
    expect(fixed.code).toBe(0);
    expect((await registryRow(ctx.organizationId))?.pendingJobs).toBe(1);
  });

  it('sem --org, falha fechada (código 1)', async () => {
    const r = await runReconcile([]);
    expect(r.code).toBe(1);
  });
});
