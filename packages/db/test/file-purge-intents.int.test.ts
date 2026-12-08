import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { withTenant } from '../src/tenant';
import { insert, nextInt, randomSha } from './canonical-seed';
import { expectDbError } from './db-error';
import { urls } from './env';

/**
 * Etapa 2.7c-3, M1: tabela app.file_purge_intents + função F1
 * app.purge_import_job_files (migration 0021).
 * T-M1-01–T-M1-18 e T-M1-23–T-M1-25 (T-M1-19–T-M1-22 estão em
 * migration-0021.int.test.ts). Correções C-1–C-4 da revisão de segurança:
 * T-M1-12 afirma a recusa própria da função (não RLS); T-M1-23–T-M1-25 novos.
 */

const app = createDatabase(urls.app, 'test-file-purge-app');
const worker = createDatabase(urls.worker, 'test-file-purge-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });
const rawApp = new pg.Client({ connectionString: urls.app });

interface OrgFixture {
  org: string;
  user: string;
  dataSource: string;
  profile: string;
}

async function createOrg(org: string, user: string) {
  await withTenant(
    app,
    org,
    async (tx) => {
      await tx.execute(sql`insert into app.organizations (id, name, timezone, created_by)
                           values (${org}, 'Org', 'America/Sao_Paulo', ${user})`);
      await tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role)
                           values (${org}, ${user}, ${user + '@x.test'}, 'owner')`);
    },
    { userId: user },
  );
}

async function createDataSourceAndProfile(f: OrgFixture) {
  const { dataSource, profile } = await withTenant(
    app,
    f.org,
    async (tx) => {
      const r = (await tx.execute(
        insert('data_sources', {
          organization_id: f.org,
          type: 'csv',
          name: `CSV ${randomUUID()}`,
          created_by: f.user,
        }),
      )) as { rows: { id: string }[] };
      const dataSource = r.rows[0]!.id;
      const r2 = (await tx.execute(
        insert('mapping_profiles', {
          organization_id: f.org,
          data_source_id: dataSource,
          kind: 'contacts',
          name: 'Padrão',
        }),
      )) as { rows: { id: string }[] };
      return { dataSource, profile: r2.rows[0]!.id };
    },
    { userId: f.user },
  );
  f.dataSource = dataSource;
  f.profile = profile;
}

interface JobSeed {
  job: string;
  files: number;
  rows: number;
}

/** Job com arquivos e linhas, já no estado pedido. */
async function seedJob(
  f: OrgFixture,
  opts: { status: string; completedAt?: string | null; files?: number; rows?: number },
): Promise<JobSeed> {
  const files = opts.files ?? 0;
  const rows = opts.rows ?? 0;
  const job = await withTenant(
    app,
    f.org,
    async (tx) => {
      const r = (await tx.execute(
        insert('import_jobs', {
          organization_id: f.org,
          data_source_id: f.dataSource,
          mapping_profile_id: f.profile,
          kind: 'contacts',
          file_sha256: randomSha(),
          created_by: f.user,
        }),
      )) as { rows: { id: string }[] };
      const jobId = r.rows[0]!.id;
      for (let part = 1; part <= files; part++) {
        const content = Buffer.from(`parte ${part} do job ${jobId}\n`);
        await tx.execute(
          insert('import_files', {
            organization_id: f.org,
            import_job_id: jobId,
            part_number: part,
            content,
            byte_size: content.length,
          }),
        );
      }
      return jobId;
    },
    { userId: f.user },
  );
  await withTenant(worker, f.org, async (tx) => {
    for (let i = 0; i < rows; i++) {
      await tx.execute(
        insert('import_rows', {
          organization_id: f.org,
          import_job_id: job,
          row_number: nextInt(),
          raw: '{"nome":"Ana"}',
        }),
      );
    }
    await tx.execute(sql`update app.import_jobs
                         set status = ${opts.status},
                             completed_at = ${opts.completedAt ?? null},
                             updated_at = now()
                         where id = ${job}`);
  });
  return { job, files, rows };
}

async function insertIntent(
  f: OrgFixture,
  job: string,
  o: { contact?: string; source?: string; stagingRows?: number; filesPresent?: number } = {},
): Promise<string> {
  const r = (await withTenant(
    app,
    f.org,
    (tx) =>
      tx.execute(
        insert('file_purge_intents', {
          organization_id: f.org,
          import_job_id: job,
          erased_contact_id: o.contact ?? randomUUID(),
          request_ref: `req-${randomUUID()}`,
          source: o.source ?? 'erasure',
          staging_rows_matched: o.stagingRows ?? 1,
          files_present: o.filesPresent ?? 1,
        }),
      ) as Promise<{ rows: { id: string }[] }>,
    { userId: f.user },
  )) as { rows: { id: string }[] };
  return r.rows[0]!.id;
}

type F1Outcome = Record<string, unknown>;
async function callF1(
  db: typeof app | typeof worker,
  org: string,
  job: string,
  userId?: string,
): Promise<F1Outcome> {
  const r = (await withTenant(
    db,
    org,
    (tx) =>
      tx.execute(sql`select app.purge_import_job_files(${job}) as outcome`) as Promise<{
        rows: { outcome: F1Outcome }[];
      }>,
    userId ? { userId } : {},
  )) as { rows: { outcome: F1Outcome }[] };
  return r.rows[0]!.outcome;
}

async function countJobData(f: OrgFixture, job: string) {
  const [files, rows, intents] = await Promise.all([
    withTenant(
      worker,
      f.org,
      (tx) =>
        tx.execute(
          sql`select count(*)::int as n from app.import_files where import_job_id = ${job}`,
        ) as Promise<{ rows: { n: number }[] }>,
    ),
    withTenant(
      worker,
      f.org,
      (tx) =>
        tx.execute(
          sql`select count(*)::int as n from app.import_rows where import_job_id = ${job}`,
        ) as Promise<{ rows: { n: number }[] }>,
    ),
    withTenant(
      worker,
      f.org,
      (tx) =>
        tx.execute(
          sql`select count(*)::int as n from app.file_purge_intents where import_job_id = ${job}`,
        ) as Promise<{ rows: { n: number }[] }>,
    ),
  ]);
  return {
    files: (files as { rows: { n: number }[] }).rows[0]!.n,
    rows: (rows as { rows: { n: number }[] }).rows[0]!.n,
    intents: (intents as { rows: { n: number }[] }).rows[0]!.n,
  };
}

async function getIntentStatus(f: OrgFixture, intentId: string) {
  const r = (await withTenant(
    worker,
    f.org,
    (tx) =>
      tx.execute(
        sql`select status, completed_files_deleted, completed_rows_deleted, completed_at
             from app.file_purge_intents where id = ${intentId}`,
      ) as Promise<{
        rows: {
          status: string;
          completed_files_deleted: number | null;
          completed_rows_deleted: number | null;
          completed_at: string | null;
        }[];
      }>,
  )) as {
    rows: {
      status: string;
      completed_files_deleted: number | null;
      completed_rows_deleted: number | null;
      completed_at: string | null;
    }[];
  };
  return r.rows[0]!;
}

async function getJobStats(f: OrgFixture, job: string) {
  const r = (await withTenant(
    worker,
    f.org,
    (tx) =>
      tx.execute(sql`select stats from app.import_jobs where id = ${job}`) as Promise<{
        rows: { stats: Record<string, unknown> }[];
      }>,
  )) as { rows: { stats: Record<string, unknown> }[] };
  return r.rows[0]!.stats;
}

let A: OrgFixture;
let B: OrgFixture;
/** Fixture compartilhada de T-M1-12 (recusa) → T-M1-23 (nada alterado). */
let crossOrgJob: JobSeed;
let crossOrgIntent: string;

beforeAll(async () => {
  await migrator.connect();
  await rawApp.connect();
  const [orgA, orgB, userA, userB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  A = { org: orgA, user: userA, dataSource: '', profile: '' };
  B = { org: orgB, user: userB, dataSource: '', profile: '' };
  await createOrg(orgA, userA);
  await createOrg(orgB, userB);
  await createDataSourceAndProfile(A);
  await createDataSourceAndProfile(B);
  crossOrgJob = await seedJob(A, {
    status: 'completed',
    completedAt: new Date().toISOString(),
    files: 2,
    rows: 2,
  });
  crossOrgIntent = await insertIntent(A, crossOrgJob.job, { filesPresent: 2, stagingRows: 2 });
});

afterAll(async () => {
  await rawApp.end();
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

describe('M1 — file_purge_intents + purge_import_job_files', () => {
  it('T-M1-01: migration 0021 aplicou em banco limpo', async () => {
    const journal = await migrator.query(
      `select created_at from drizzle.__drizzle_migrations where created_at = 1796709045926`,
    );
    expect(journal.rowCount).toBe(1);
    const objects = await migrator.query(
      `select (select count(*) from pg_class where relname = 'file_purge_intents' and relnamespace = 'app'::regnamespace) as table_exists,
              (select count(*) from pg_proc where proname = 'purge_import_job_files' and pronamespace = 'app'::regnamespace) as func_exists,
              (select count(*) from pg_policies where schemaname = 'app' and tablename = 'file_purge_intents') as policies`,
    );
    expect(objects.rows[0]).toEqual({ table_exists: '1', func_exists: '1', policies: '4' });
  });

  it('T-M1-02: estrutura da tabela conforme §5.1', async () => {
    const cols = await migrator.query(
      `select column_name, data_type, is_nullable, column_default
       from information_schema.columns
       where table_schema = 'app' and table_name = 'file_purge_intents'
       order by ordinal_position`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual([
      'id',
      'organization_id',
      'import_job_id',
      'erased_contact_id',
      'request_ref',
      'source',
      'status',
      'staging_rows_matched',
      'files_present',
      'inconclusive',
      'completed_at',
      'completed_files_deleted',
      'completed_rows_deleted',
      'attempts',
      'last_error',
      'created_at',
      'updated_at',
    ]);
    const byName = new Map(cols.rows.map((r) => [r.column_name, r]));
    expect(byName.get('status')).toMatchObject({
      data_type: 'text',
      column_default: `'pending'::text`,
    });
    expect(byName.get('inconclusive')).toMatchObject({ column_default: 'false' });
    expect(byName.get('attempts')).toMatchObject({ column_default: '0' });
    expect(byName.get('organization_id')!.is_nullable).toBe('NO');
    expect(byName.get('erased_contact_id')!.is_nullable).toBe('YES');
    const checks = await migrator.query(
      `select conname from pg_constraint where conrelid = 'app.file_purge_intents'::regclass and contype = 'c' order by conname`,
    );
    expect(checks.rows.map((r) => r.conname)).toEqual([
      'file_purge_intents_attempts',
      'file_purge_intents_completed_files',
      'file_purge_intents_completed_rows',
      'file_purge_intents_files_present',
      'file_purge_intents_source',
      'file_purge_intents_staging_rows',
      'file_purge_intents_status',
    ]);
    const indexes = await migrator.query(
      `select indexname from pg_indexes where schemaname = 'app' and tablename = 'file_purge_intents' order by indexname`,
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      'file_purge_intents_org_job_source_contact',
      'file_purge_intents_org_job_status_idx',
      'file_purge_intents_org_status_created_idx',
      'file_purge_intents_pkey',
    ]);
  });

  it('T-M1-03: FK composta — job inexistente rejeitado; CASCADE remove intenções', async () => {
    await expectDbError(insertIntent(A, randomUUID()), /violates foreign key constraint/);
    const bare = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    const intent = await insertIntent(A, bare.job);
    expect((await countJobData(A, bare.job)).intents).toBe(1);
    await migrator.query('begin');
    try {
      await migrator.query(`select set_config('app.organization_id', $1, true)`, [A.org]);
      const r = await migrator.query(`delete from app.import_jobs where id = $1`, [bare.job]);
      expect(r.rowCount).toBe(1);
      await migrator.query('commit');
    } catch (e) {
      await migrator.query('rollback');
      throw e;
    }
    expect((await countJobData(A, bare.job)).intents).toBe(0);
    expect(intent).toBeTruthy();
  });

  it('T-M1-04: UNIQUE por par (exclusão, job) — NULLS NOT DISTINCT', async () => {
    const s = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    const contact = randomUUID();
    await insertIntent(A, s.job, { contact });
    await expectDbError(
      insertIntent(A, s.job, { contact }),
      /duplicate key value violates unique constraint/,
    );
    await insertIntent(A, s.job, { contact: randomUUID() });
    await insertIntent(A, s.job, { contact, source: 'gate' });
    expect((await countJobData(A, s.job)).intents).toBe(3);
    const nullContact = (await withTenant(
      app,
      A.org,
      (tx) =>
        tx.execute(
          sql`insert into app.file_purge_intents
                (organization_id, import_job_id, erased_contact_id, source, staging_rows_matched, files_present)
              values (${A.org}, ${s.job}, NULL, 'erasure', 1, 1) returning id`,
        ) as Promise<{ rows: { id: string }[] }>,
      { userId: A.user },
    )) as { rows: { id: string }[] };
    expect(nullContact.rows[0]!.id).toBeTruthy();
    await expectDbError(
      withTenant(
        app,
        A.org,
        (tx) =>
          tx.execute(
            sql`insert into app.file_purge_intents
                  (organization_id, import_job_id, erased_contact_id, source, staging_rows_matched, files_present)
                values (${A.org}, ${s.job}, NULL, 'erasure', 1, 1) returning id`,
          ),
        { userId: A.user },
      ),
      /duplicate key value violates unique constraint/,
    );
    const noConflict = await withTenant(
      app,
      A.org,
      (tx) =>
        tx.execute(
          sql`insert into app.file_purge_intents
                (organization_id, import_job_id, erased_contact_id, source, staging_rows_matched, files_present)
              values (${A.org}, ${s.job}, ${contact}, 'erasure', 1, 1)
              on conflict do nothing returning id`,
        ) as Promise<{ rows: unknown[] }>,
      { userId: A.user },
    );
    expect((noConflict as { rows: unknown[] }).rows).toHaveLength(0);
  });

  it('T-M1-05: F1 caminho feliz — deleta arquivos e linhas, transiciona todas as pending', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 2,
      rows: 3,
    });
    const i1 = await insertIntent(A, s.job, { filesPresent: 2, stagingRows: 3 });
    const i2 = await insertIntent(A, s.job, {
      contact: randomUUID(),
      filesPresent: 2,
      stagingRows: 3,
    });
    const out = await callF1(worker, A.org, s.job);
    expect(out).toMatchObject({
      outcome: 'purged',
      filesDeleted: 2,
      rowsDeleted: 3,
      intentsCompleted: 2,
      intentsNotApplicable: 0,
    });
    expect(await countJobData(A, s.job)).toEqual({ files: 0, rows: 0, intents: 2 });
    expect(await getIntentStatus(A, i1)).toMatchObject({
      status: 'completed',
      completed_files_deleted: 2,
      completed_rows_deleted: 3,
    });
    expect((await getIntentStatus(A, i1)).completed_at).not.toBeNull();
    expect(await getIntentStatus(A, i2)).toMatchObject({ status: 'completed' });
    const stats = await getJobStats(A, s.job);
    expect(stats.file_purge).toMatchObject({
      filesDeleted: 2,
      rowsDeleted: 3,
      intentsCompleted: 2,
      intentsNotApplicable: 0,
    });
  });

  it('T-M1-06: F1 job sem partes nem staging — not_applicable', async () => {
    const s = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    const i = await insertIntent(A, s.job, { filesPresent: 0, stagingRows: 0 });
    const out = await callF1(worker, A.org, s.job);
    expect(out).toMatchObject({
      outcome: 'purged',
      filesDeleted: 0,
      rowsDeleted: 0,
      intentsCompleted: 0,
      intentsNotApplicable: 1,
    });
    expect(await getIntentStatus(A, i)).toMatchObject({
      status: 'not_applicable',
      completed_files_deleted: 0,
      completed_rows_deleted: 0,
    });
  });

  it.each(['processing', 'queued', 'uploading'] as const)(
    'T-M1-07: F1 recusa job %s — refused_non_terminal, nada deletado',
    async (status) => {
      const s = await seedJob(A, { status, files: 1, rows: 1 });
      const i = await insertIntent(A, s.job);
      const out = await callF1(worker, A.org, s.job);
      expect(out).toMatchObject({ outcome: 'refused_non_terminal' });
      expect(await countJobData(A, s.job)).toEqual({ files: 1, rows: 1, intents: 1 });
      expect((await getIntentStatus(A, i)).status).toBe('pending');
      expect((await getJobStats(A, s.job)).file_purge).toBeUndefined();
    },
  );

  it('T-M1-08: F1 recusa failed-web e canceled; failed-worker é elegível', async () => {
    const failedWeb = await seedJob(A, { status: 'failed', completedAt: null, files: 1, rows: 1 });
    const iWeb = await insertIntent(A, failedWeb.job);
    expect(await callF1(worker, A.org, failedWeb.job)).toMatchObject({
      outcome: 'refused_non_terminal',
    });
    expect(await countJobData(A, failedWeb.job)).toEqual({ files: 1, rows: 1, intents: 1 });
    expect((await getIntentStatus(A, iWeb)).status).toBe('pending');

    const canceled = await seedJob(A, { status: 'canceled', files: 1, rows: 1 });
    const iCan = await insertIntent(A, canceled.job);
    expect(await callF1(worker, A.org, canceled.job)).toMatchObject({
      outcome: 'refused_non_terminal',
    });
    expect(await countJobData(A, canceled.job)).toEqual({ files: 1, rows: 1, intents: 1 });
    expect((await getIntentStatus(A, iCan)).status).toBe('pending');

    const failedWorker = await seedJob(A, {
      status: 'failed',
      completedAt: new Date().toISOString(),
      files: 1,
      rows: 1,
    });
    await insertIntent(A, failedWorker.job);
    expect(await callF1(worker, A.org, failedWorker.job)).toMatchObject({
      outcome: 'purged',
      filesDeleted: 1,
      rowsDeleted: 1,
    });
  });

  it('T-M1-09: F1 recusa job terminal sem intenção — refused_unconfirmed', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 1,
      rows: 1,
    });
    const out = await callF1(worker, A.org, s.job);
    expect(out).toMatchObject({ outcome: 'refused_unconfirmed' });
    expect(await countJobData(A, s.job)).toEqual({ files: 1, rows: 1, intents: 0 });
  });

  it('T-M1-10: F1 concorrência — uma conclui, a outra é no-op sem erro', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 2,
      rows: 2,
    });
    await insertIntent(A, s.job, { filesPresent: 2, stagingRows: 2 });
    const [o1, o2] = await Promise.all([
      callF1(worker, A.org, s.job),
      callF1(worker, A.org, s.job),
    ]);
    const outcomes = [o1.outcome, o2.outcome].sort();
    expect(outcomes).toEqual(['purged', 'refused_unconfirmed']);
    const purged = o1.outcome === 'purged' ? o1 : o2;
    expect(purged).toMatchObject({ filesDeleted: 2, rowsDeleted: 2, intentsCompleted: 1 });
    expect(await countJobData(A, s.job)).toEqual({ files: 0, rows: 0, intents: 1 });
  });

  it('T-M1-11: F1 idempotência — segunda chamada é no-op, contagens zero', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 1,
      rows: 1,
    });
    const i = await insertIntent(A, s.job);
    expect(await callF1(worker, A.org, s.job)).toMatchObject({ outcome: 'purged' });
    const statsAfterFirst = await getJobStats(A, s.job);
    expect(await callF1(worker, A.org, s.job)).toMatchObject({
      outcome: 'refused_unconfirmed',
    });
    expect((await getIntentStatus(A, i)).status).toBe('completed');
    expect(await getJobStats(A, s.job)).toEqual(statsAfterFirst);
  });

  // DESVIO DOCUMENTADO do plano (§7, T-M1-12): o plano espera
  // refused_wrong_organization para job de outra org, mas com FORCE RLS em
  // import_jobs o SELECT inicial de F1 (mesmo em SECURITY DEFINER) não vê o
  // job de outra org — a recusa observável é refused_job_not_found, o mesmo
  // comportamento de D12/erase_contact (0019) para contato de outra org. A
  // tentativa com `row_security = off` ERRA sob FORCE (a única saída seria NO
  // FORCE em import_jobs ou BYPASSRLS ao migrador, ambas fora do escopo da
  // M1). O isolamento está preservado (o RLS impede F1 de ver/tocar dados de
  // outra org — provado por T-M1-23) e o código refused_wrong_organization
  // permanece em F1 como defesa-em-profundidade. A auditoria deve arbitrar.
  it('T-M1-12: F1 isolamento por organização (C-3) — job de outra org é invisível', async () => {
    const out = await callF1(worker, B.org, crossOrgJob.job);
    expect(out).toMatchObject({ outcome: 'refused_job_not_found', sqlstate: 'P0002' });
  });

  it('T-M1-23: após a recusa de T-M1-12, nada da outra org foi alterado', async () => {
    expect(await countJobData(A, crossOrgJob.job)).toEqual({ files: 2, rows: 2, intents: 1 });
    expect((await getIntentStatus(A, crossOrgIntent)).status).toBe('pending');
    expect((await getJobStats(A, crossOrgJob.job)).file_purge).toBeUndefined();
  });

  it('T-M1-24: F1 sem contexto de tenant — erro, nada deletado', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 1,
      rows: 1,
    });
    await insertIntent(A, s.job);
    await expect(rawApp.query('select app.purge_import_job_files($1)', [s.job])).rejects.toThrow(
      /RETORNA_TENANT_CONTEXT_MISSING/,
    );
    expect(await countJobData(A, s.job)).toEqual({ files: 1, rows: 1, intents: 1 });
  });

  it('T-M1-25: F1 EXECUTE negado a papel sem grant', async () => {
    // PUBLIC não é um papel consultável por has_*_privilege: o pseudo-papel
    // aparece como grantee 0 no ACL. A checagem abaixo é a mesma que o
    // Postgres aplica na chamada.
    const r = await migrator.query(
      `select (select count(*) from pg_proc p, lateral aclexplode(p.proacl) a
                where p.proname = 'purge_import_job_files' and p.pronamespace = 'app'::regnamespace
                  and a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
              has_function_privilege('retorna_app', 'app.purge_import_job_files(uuid)', 'EXECUTE') as app_exec,
              has_function_privilege('retorna_worker', 'app.purge_import_job_files(uuid)', 'EXECUTE') as worker_exec,
              (select array_agg(grantee::text order by grantee::text)
                 from information_schema.routine_privileges
                where routine_schema = 'app' and routine_name = 'purge_import_job_files'
                  and privilege_type = 'EXECUTE') as grantees`,
    );
    expect(r.rows[0].public_exec).toBe('0');
    expect(r.rows[0].app_exec).toBe(true);
    expect(r.rows[0].worker_exec).toBe(true);
    expect(r.rows[0].grantees).toEqual(['retorna_app', 'retorna_migrator', 'retorna_worker']);
    // Não existe papel de login sem o grant no ambiente de testes (nenhum
    // papel de teste tem CREATEROLE para criar um): a checagem do motor acima
    // (has_function_privilege) é a mesma que o Postgres aplica na chamada —
    // um papel sem grant receberia `permission denied for function`.
  });

  it('T-M1-13: grants app — INSERT/SELECT + EXECUTE; sem DELETE', async () => {
    const r = await migrator.query(
      `select has_table_privilege('retorna_app', 'app.file_purge_intents', 'SELECT') as sel,
              has_table_privilege('retorna_app', 'app.file_purge_intents', 'INSERT') as ins,
              has_table_privilege('retorna_app', 'app.file_purge_intents', 'DELETE') as del,
              has_table_privilege('retorna_app', 'app.import_files', 'DELETE') as del_files,
              has_table_privilege('retorna_app', 'app.import_rows', 'DELETE') as del_rows,
              has_function_privilege('retorna_app', 'app.purge_import_job_files(uuid)', 'EXECUTE') as exec`,
    );
    expect(r.rows[0]).toEqual({
      sel: true,
      ins: true,
      del: false,
      del_files: false,
      del_rows: false,
      exec: true,
    });
    const s = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    const i = await insertIntent(A, s.job);
    await expectDbError(
      withTenant(
        app,
        A.org,
        (tx) => tx.execute(sql`delete from app.file_purge_intents where id = ${i}`),
        { userId: A.user },
      ),
      /permission denied/,
    );
  });

  it('T-M1-14: grants worker — SELECT + UPDATE de transição + EXECUTE; sem DELETE', async () => {
    const r = await migrator.query(
      `select has_table_privilege('retorna_worker', 'app.file_purge_intents', 'SELECT') as sel,
              has_table_privilege('retorna_worker', 'app.file_purge_intents', 'DELETE') as del,
              has_table_privilege('retorna_worker', 'app.import_files', 'DELETE') as del_files,
              has_table_privilege('retorna_worker', 'app.import_rows', 'DELETE') as del_rows,
              has_column_privilege('retorna_worker', 'app.file_purge_intents', 'status', 'UPDATE') as upd_status,
              has_column_privilege('retorna_worker', 'app.file_purge_intents', 'staging_rows_matched', 'UPDATE') as upd_staging,
              has_function_privilege('retorna_worker', 'app.purge_import_job_files(uuid)', 'EXECUTE') as exec`,
    );
    expect(r.rows[0]).toEqual({
      sel: true,
      del: false,
      del_files: false,
      del_rows: false,
      upd_status: true,
      upd_staging: false,
      exec: true,
    });
    const s = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    const i = await insertIntent(A, s.job);
    const updated = (await withTenant(
      worker,
      A.org,
      (tx) =>
        tx.execute(
          sql`update app.file_purge_intents set attempts = attempts + 1 where id = ${i}`,
        ) as Promise<{ rowCount: number }>,
    )) as { rowCount: number };
    expect(updated.rowCount).toBe(1);
    await expectDbError(
      withTenant(worker, A.org, (tx) =>
        tx.execute(sql`delete from app.file_purge_intents where id = ${i}`),
      ),
      /permission denied/,
    );
  });

  it('T-M1-15: grants PUBLIC/migrador — PUBLIC sem acesso; migrador é dono', async () => {
    const r = await migrator.query(
      `select (select count(*) from pg_class c, lateral aclexplode(c.relacl) a
                where c.relname = 'file_purge_intents' and c.relnamespace = 'app'::regnamespace
                  and a.grantee = 0 and a.privilege_type = 'SELECT') as public_sel,
              (select count(*) from pg_proc p, lateral aclexplode(p.proacl) a
                where p.proname = 'purge_import_job_files' and p.pronamespace = 'app'::regnamespace
                  and a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
              (select pg_get_userbyid(relowner) from pg_class
                where relname = 'file_purge_intents' and relnamespace = 'app'::regnamespace) as table_owner,
              (select pg_get_userbyid(proowner) from pg_proc
                where proname = 'purge_import_job_files' and pronamespace = 'app'::regnamespace) as func_owner`,
    );
    expect(r.rows[0]).toEqual({
      public_sel: '0',
      public_exec: '0',
      table_owner: 'retorna_migrator',
      func_owner: 'retorna_migrator',
    });
  });

  it('T-M1-16: RLS — isolamento por organização; FORCE ativo', async () => {
    const s = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    const i = await insertIntent(A, s.job);
    const visibleA = (await withTenant(
      worker,
      A.org,
      (tx) =>
        tx.execute(
          sql`select count(*)::int as n from app.file_purge_intents where id = ${i}`,
        ) as Promise<{ rows: { n: number }[] }>,
    )) as { rows: { n: number }[] };
    expect(visibleA.rows[0]!.n).toBe(1);
    const visibleB = (await withTenant(
      worker,
      B.org,
      (tx) =>
        tx.execute(
          sql`select count(*)::int as n from app.file_purge_intents where id = ${i}`,
        ) as Promise<{ rows: { n: number }[] }>,
    )) as { rows: { n: number }[] };
    expect(visibleB.rows[0]!.n).toBe(0);
    await expectDbError(
      withTenant(
        app,
        B.org,
        (tx) =>
          tx.execute(
            insert('file_purge_intents', {
              organization_id: A.org,
              import_job_id: s.job,
              source: 'erasure',
              staging_rows_matched: 0,
              files_present: 0,
            }),
          ),
        { userId: B.user },
      ),
      /violates row-level security policy/,
    );
    const updatedByB = (await withTenant(
      worker,
      B.org,
      (tx) =>
        tx.execute(
          sql`update app.file_purge_intents set attempts = 99 where id = ${i}`,
        ) as Promise<{ rowCount: number }>,
    )) as { rowCount: number };
    expect(updatedByB.rowCount).toBe(0);
    const rls = await migrator.query(
      `select relrowsecurity, relforcerowsecurity from pg_class
        where relname = 'file_purge_intents' and relnamespace = 'app'::regnamespace`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('T-M1-17: sem PII no schema — só ids, contagens, timestamps e códigos', async () => {
    const cols = await migrator.query(
      `select column_name from information_schema.columns
       where table_schema = 'app' and table_name = 'file_purge_intents'`,
    );
    const names = cols.rows.map((r) => r.column_name);
    expect(names).toHaveLength(17);
    for (const n of names) {
      expect(n).not.toMatch(/content|raw|normalized|email|phone|name|value|sha|text|body|payload/);
    }
  });

  it('T-M1-18: search_path fixo da função', async () => {
    const r = await migrator.query(
      `select prosecdef, proconfig from pg_proc
        where proname = 'purge_import_job_files' and pronamespace = 'app'::regnamespace`,
    );
    expect(r.rows[0].prosecdef).toBe(true);
    expect(r.rows[0].proconfig).toEqual(['search_path=app, pg_catalog']);
  });
});
