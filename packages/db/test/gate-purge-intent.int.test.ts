import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { withTenant } from '../src/tenant';
import { insert, nextInt, randomSha } from './canonical-seed';
import { expectDbError } from './db-error';
import { urls } from './env';

/**
 * Etapa 2.7c-3, PR 2.7c-3b: função controlada app.record_gate_purge_intent
 * (migration 0022, decisão D-2 alternativa B — sem INSERT direto ao worker).
 * Bateria de segurança D2-01–D2-10 (plano §12.5) + verificações da migration
 * 0022 (D2-M1–D2-M3, no padrão de T-M1-19–T-M1-22). Prova por sonda viva no
 * banco de testes (estilo T-M1-12/T-M1-23), nunca só por catálogo.
 *
 * Divisão de cobertura: a segunda metade de D2-02 (mensagem com
 * (jobA, orgB)) e a segunda metade de D2-06 (re-consolidação duplicada)
 * vivem nos testes de integração do core (import-purge.int.test.ts, G1),
 * porque dependem de processImport — não do banco isolado.
 */

const app = createDatabase(urls.app, 'test-gate-purge-app');
const worker = createDatabase(urls.worker, 'test-gate-purge-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });
const rawApp = new pg.Client({ connectionString: urls.app });
const rawWorker = new pg.Client({ connectionString: urls.worker });

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const readMigration = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');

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
  suppressedRows: number;
}

/** Job com arquivos e linhas, já no estado pedido. */
async function seedJob(
  f: OrgFixture,
  opts: {
    status: string;
    completedAt?: string | null;
    files?: number;
    rows?: number;
    suppressedRows?: number;
  },
): Promise<JobSeed> {
  const files = opts.files ?? 0;
  const rows = opts.rows ?? 0;
  const suppressedRows = opts.suppressedRows ?? 0;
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
    for (let i = 0; i < suppressedRows; i++) {
      await tx.execute(
        insert('import_rows', {
          organization_id: f.org,
          import_job_id: job,
          row_number: nextInt(),
          raw: '{}',
          status: 'erasure_suppressed',
        }),
      );
    }
    await tx.execute(sql`update app.import_jobs
                         set status = ${opts.status},
                             completed_at = ${opts.completedAt ?? null},
                             updated_at = now()
                         where id = ${job}`);
  });
  return { job, files, rows, suppressedRows };
}

type GateOutcome = Record<string, unknown>;
async function callGate(
  db: typeof app | typeof worker,
  org: string,
  job: string,
): Promise<GateOutcome> {
  const r = (await withTenant(
    db,
    org,
    (tx) =>
      tx.execute(sql`select app.record_gate_purge_intent(${job}) as outcome`) as Promise<{
        rows: { outcome: GateOutcome }[];
      }>,
  )) as { rows: { outcome: GateOutcome }[] };
  return r.rows[0]!.outcome;
}

type F1Outcome = Record<string, unknown>;
async function callF1(
  db: typeof app | typeof worker,
  org: string,
  job: string,
): Promise<F1Outcome> {
  const r = (await withTenant(
    db,
    org,
    (tx) =>
      tx.execute(sql`select app.purge_import_job_files(${job}) as outcome`) as Promise<{
        rows: { outcome: F1Outcome }[];
      }>,
  )) as { rows: { outcome: F1Outcome }[] };
  return r.rows[0]!.outcome;
}

async function countIntents(f: OrgFixture, job: string) {
  const r = (await withTenant(
    worker,
    f.org,
    (tx) =>
      tx.execute(
        sql`select count(*)::int as n from app.file_purge_intents where import_job_id = ${job}`,
      ) as Promise<{ rows: { n: number }[] }>,
  )) as { rows: { n: number }[] };
  return r.rows[0]!.n;
}

async function getIntent(f: OrgFixture, job: string, source: string) {
  const r = (await withTenant(
    worker,
    f.org,
    (tx) =>
      tx.execute(
        sql`select organization_id, import_job_id, erased_contact_id, request_ref,
                    source, status, staging_rows_matched, files_present, inconclusive
             from app.file_purge_intents where import_job_id = ${job} and source = ${source}`,
      ) as Promise<{
        rows: {
          organization_id: string;
          import_job_id: string;
          erased_contact_id: string | null;
          request_ref: string | null;
          source: string;
          status: string;
          staging_rows_matched: number;
          files_present: number;
          inconclusive: boolean;
        }[];
      }>,
  )) as {
    rows: {
      organization_id: string;
      import_job_id: string;
      erased_contact_id: string | null;
      request_ref: string | null;
      source: string;
      status: string;
      staging_rows_matched: number;
      files_present: number;
      inconclusive: boolean;
    }[];
  };
  return r.rows[0];
}

let A: OrgFixture;
let B: OrgFixture;
/** Fixture compartilhada de D2-01 (recusa) → D2-10 (nada alterado). */
let crossOrgJob: JobSeed;

beforeAll(async () => {
  await migrator.connect();
  await rawApp.connect();
  await rawWorker.connect();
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
    suppressedRows: 1,
  });
});

afterAll(async () => {
  await rawWorker.end();
  await rawApp.end();
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

describe('2.7c-3b — função controlada app.record_gate_purge_intent (D-2)', () => {
  it('D2-M1: migration 0022 aplicou em banco com histórico; reexecução segura', async () => {
    const journal = await migrator.query(
      `select created_at from drizzle.__drizzle_migrations where created_at = 1796715844138`,
    );
    expect(journal.rowCount).toBe(1);
    const objects = await migrator.query(
      `select (select count(*) from pg_proc where proname = 'record_gate_purge_intent' and pronamespace = 'app'::regnamespace) as func_exists,
              (select count(*) from pg_class where relname = 'file_purge_intents' and relnamespace = 'app'::regnamespace) as table_exists`,
    );
    expect(objects.rows[0]).toEqual({ func_exists: '1', table_exists: '1' });
    // Reexecução segura: o arquivo 0022 roda de novo sem falha (CREATE OR
    // REPLACE + REVOKE/GRANT idempotentes) e nada muda.
    const file = readMigration('0022_etapa2_gate_purge_intent_function.sql');
    await migrator.query('begin');
    try {
      await migrator.query(file);
      await migrator.query('commit');
    } catch (e) {
      await migrator.query('rollback');
      throw e;
    }
    const after = await migrator.query(
      `select (select count(*) from pg_proc where proname = 'record_gate_purge_intent' and pronamespace = 'app'::regnamespace) as func_exists,
              has_function_privilege('retorna_worker', 'app.record_gate_purge_intent(uuid)', 'EXECUTE') as worker_exec`,
    );
    expect(after.rows[0]).toEqual({ func_exists: '1', worker_exec: true });
  });

  it('D2-M2: journal monotônico — when 0022 > 1796709045926 e crescente', async () => {
    const journal = JSON.parse(readMigration('meta/_journal.json')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
    // A cauda do journal cresce com novas migrations (0023 em diante): o
    // teste pinava o total (23) e a última entrada (0022) e ficou obsoleto
    // na PR B1/X1 — o que ele garante é a entrada 0022 e a monotonicidade.
    expect(entries.length).toBeGreaterThanOrEqual(23);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.when).toBeGreaterThan(entries[i - 1]!.when);
    }
    const last = entries.find((e) => e.idx === 22)!;
    expect(last).toMatchObject({ idx: 22, tag: '0022_etapa2_gate_purge_intent_function' });
    expect(last.when).toBeGreaterThan(1796709045926);
    const live = await migrator.query(
      `select created_at from drizzle.__drizzle_migrations where created_at = $1`,
      [last.when],
    );
    expect(live.rowCount).toBe(1);
  });

  it('D2-M3: snapshot 0022 idêntico ao 0021 (sem mudança de schema)', async () => {
    const snap22 = JSON.parse(readMigration('meta/0022_snapshot.json')) as {
      id: string;
      prevId: string;
      tables: Record<string, unknown>;
    };
    const snap21 = JSON.parse(readMigration('meta/0021_snapshot.json')) as {
      id: string;
      prevId: string;
      tables: Record<string, unknown>;
    };
    expect(snap22.prevId).toBe(snap21.id);
    expect(snap22.id).not.toBe(snap21.id);
    expect(snap22.tables).toEqual(snap21.tables);
  });

  it('D2-01: cross-tenant — worker, contexto B, job de A ⇒ refused_job_not_found, sem intenção', async () => {
    const out = await callGate(worker, B.org, crossOrgJob.job);
    expect(out).toMatchObject({ outcome: 'refused_job_not_found', sqlstate: 'P0002' });
    expect(await countIntents(A, crossOrgJob.job)).toBe(0);
    expect(await countIntents(B, crossOrgJob.job)).toBe(0);
  });

  it('D2-02: manipulação de contexto — set_config para org B + job de A ⇒ recusa, sem insert', async () => {
    // Sonda viva com o contexto forjado na sessão (o mesmo que withTenant
    // faria com organizationId=B): o job de A é invisível sob RLS.
    await rawWorker.query('begin');
    try {
      await rawWorker.query(`select set_config('app.organization_id', $1, true)`, [B.org]);
      const r = await rawWorker.query(`select app.record_gate_purge_intent($1) as outcome`, [
        crossOrgJob.job,
      ]);
      expect(r.rows[0]!.outcome).toMatchObject({
        outcome: 'refused_job_not_found',
        sqlstate: 'P0002',
      });
      await rawWorker.query('commit');
    } catch (e) {
      await rawWorker.query('rollback');
      throw e;
    }
    expect(await countIntents(A, crossOrgJob.job)).toBe(0);
    // A segunda metade (mensagem com (jobA, orgB) na consolidação) é coberta
    // no teste de integração do core (import-purge.int.test.ts, G1).
  });

  it('D2-03: sem INSERT direto — INSERT como worker ⇒ permission denied (prova viva) + catálogo', async () => {
    const s = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    await expectDbError(
      withTenant(worker, A.org, (tx) =>
        tx.execute(
          sql`insert into app.file_purge_intents
                  (organization_id, import_job_id, erased_contact_id, source, staging_rows_matched, files_present)
                values (${A.org}, ${s.job}, NULL, 'gate', 0, 0)`,
        ),
      ),
      /permission denied/,
    );
    expect(await countIntents(A, s.job)).toBe(0);
    const r = await migrator.query(
      `select has_table_privilege('retorna_worker', 'app.file_purge_intents', 'INSERT') as ins,
              has_table_privilege('retorna_worker', 'app.file_purge_intents', 'SELECT') as sel`,
    );
    expect(r.rows[0]).toEqual({ ins: false, sel: true });
  });

  it('D2-04: sem contexto de tenant — erro, nada criado', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 1,
      rows: 1,
    });
    await expect(
      rawWorker.query('select app.record_gate_purge_intent($1)', [s.job]),
    ).rejects.toThrow(/RETORNA_TENANT_CONTEXT_MISSING/);
    expect(await countIntents(A, s.job)).toBe(0);
  });

  it('D2-05: contagens derivadas internamente — staging suprimido e partes reais', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 3,
      rows: 1,
      suppressedRows: 2,
    });
    const out = await callGate(worker, A.org, s.job);
    expect(out).toMatchObject({
      outcome: 'recorded',
      stagingRowsMatched: 2,
      filesPresent: 3,
    });
    const intent = await getIntent(A, s.job, 'gate');
    expect(intent).toMatchObject({
      organization_id: A.org,
      import_job_id: s.job,
      erased_contact_id: null,
      request_ref: null,
      source: 'gate',
      status: 'pending',
      staging_rows_matched: 2,
      files_present: 3,
      inconclusive: false,
    });
  });

  it('D2-06: idempotência — segunda chamada ⇒ uma única linha (already_exists)', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 1,
      suppressedRows: 1,
    });
    expect(await callGate(worker, A.org, s.job)).toMatchObject({ outcome: 'recorded' });
    expect(await callGate(worker, A.org, s.job)).toMatchObject({ outcome: 'already_exists' });
    expect(await countIntents(A, s.job)).toBe(1);
    // A segunda metade (re-consolidação duplicada ⇒ sem segunda intenção) é
    // coberta no teste de integração do core (import-purge.int.test.ts, G1).
  });

  it('D2-07: rollback — erro após a chamada ⇒ nenhuma intenção (transação do chamador)', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 1,
      suppressedRows: 1,
    });
    await expect(
      withTenant(worker, A.org, async (tx) => {
        const r = (await tx.execute(
          sql`select app.record_gate_purge_intent(${s.job}) as outcome`,
        )) as { rows: { outcome: GateOutcome }[] };
        expect(r.rows[0]!.outcome).toMatchObject({ outcome: 'recorded' });
        throw new Error('forced-rollback-after-gate-call');
      }),
    ).rejects.toThrow('forced-rollback-after-gate-call');
    expect(await countIntents(A, s.job)).toBe(0);
  });

  it('D2-08: sem erasure/completed arbitrários — só gate/pending; assinatura só aceita o job', async () => {
    const s = await seedJob(A, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      files: 1,
      suppressedRows: 1,
    });
    await callGate(worker, A.org, s.job);
    const intent = await getIntent(A, s.job, 'gate');
    expect(intent).toBeDefined();
    expect(intent!.source).toBe('gate');
    expect(intent!.status).toBe('pending');
    // A assinatura só tem p_job_id: nenhum parâmetro de org, origem, status
    // ou contagem (prova por catálogo).
    const sig = await migrator.query(
      `select proargnames, pronargs, proargtypes::text as proargtypes from pg_proc
        where proname = 'record_gate_purge_intent' and pronamespace = 'app'::regnamespace`,
    );
    expect(sig.rows[0]!.proargnames).toEqual(['p_job_id']);
    expect(sig.rows[0]!.pronargs).toBe(1);
    expect(sig.rows[0]!.proargtypes).toBe('2950'); // oid de uuid: só um uuid
    // O corpo não contém INSERT com source/status parametrizáveis nem
    // 'erasure'/'completed' como literais de escrita (só em comentário).
    const body = await migrator.query(
      `select prosrc from pg_proc
        where proname = 'record_gate_purge_intent' and pronamespace = 'app'::regnamespace`,
    );
    const src = body.rows[0]!.prosrc as string;
    const code = src.replace(/--[^\n]*\n/g, '');
    // O único INSERT da função usa os literais fixos 'gate'/'pending'.
    const insertStmt = code.match(
      /INSERT INTO app\.file_purge_intents[\s\S]*?ON CONFLICT DO NOTHING/,
    )![0];
    expect(insertStmt).toMatch(/'gate', 'pending'/);
    expect(insertStmt).not.toMatch(/'erasure'/);
    expect(insertStmt).not.toMatch(/'completed'/);
    // 'completed' só aparece na comparação de estado (passo 4), nunca como
    // valor escrito; 'erasure' não aparece no código executável.
    expect(code.replace(/v_status <> 'completed'/g, '')).not.toMatch(/'completed'/);
    expect(code).not.toMatch(/'erasure'/);
    // O worker não insere diretamente (D2-03).
  });

  it('D2-09: grants da função — PUBLIC sem EXECUTE; app sem EXECUTE; migrador é dono', async () => {
    const r = await migrator.query(
      `select (select count(*) from pg_proc p, lateral aclexplode(p.proacl) a
                where p.proname = 'record_gate_purge_intent' and p.pronamespace = 'app'::regnamespace
                  and a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
              has_function_privilege('retorna_app', 'app.record_gate_purge_intent(uuid)', 'EXECUTE') as app_exec,
              has_function_privilege('retorna_worker', 'app.record_gate_purge_intent(uuid)', 'EXECUTE') as worker_exec,
              (select pg_get_userbyid(proowner) from pg_proc
                where proname = 'record_gate_purge_intent' and pronamespace = 'app'::regnamespace) as func_owner,
              (select proconfig from pg_proc
                where proname = 'record_gate_purge_intent' and pronamespace = 'app'::regnamespace) as proconfig,
              (select prosecdef from pg_proc
                where proname = 'record_gate_purge_intent' and pronamespace = 'app'::regnamespace) as prosecdef`,
    );
    expect(r.rows[0]).toEqual({
      public_exec: '0',
      app_exec: false,
      worker_exec: true,
      func_owner: 'retorna_migrator',
      proconfig: ['search_path=app, pg_catalog'],
      prosecdef: true,
    });
    // Chamada viva como app ⇒ permission denied for function.
    const s = await seedJob(A, { status: 'completed', completedAt: new Date().toISOString() });
    await expectDbError(
      withTenant(app, A.org, (tx) =>
        tx.execute(sql`select app.record_gate_purge_intent(${s.job})`),
      ),
      /permission denied for function/,
    );
    expect(await countIntents(A, s.job)).toBe(0);
  });

  it('D2-10: regressão M1 — recusa cross-org de F1 inalterada; RLS FORCE mantido', async () => {
    // F1 (M1) continua recusando job de outra org com refused_job_not_found
    // e sem tocar nos dados (a mesma sonda de T-M1-12/T-M1-23).
    const out = await callF1(worker, B.org, crossOrgJob.job);
    expect(out).toMatchObject({ outcome: 'refused_job_not_found', sqlstate: 'P0002' });
    const counts = await withTenant(
      worker,
      A.org,
      (tx) =>
        tx.execute(
          sql`select (select count(*)::int from app.import_files where import_job_id = ${crossOrgJob.job}) as files,
                      (select count(*)::int from app.import_rows where import_job_id = ${crossOrgJob.job}) as rows,
                      (select count(*)::int from app.file_purge_intents where import_job_id = ${crossOrgJob.job}) as intents`,
        ) as Promise<{ rows: { files: number; rows: number; intents: number }[] }>,
    );
    expect(
      (counts as { rows: { files: number; rows: number; intents: number }[] }).rows[0],
    ).toEqual({
      files: 2,
      rows: 3,
      intents: 0,
    });
    // RLS FORCE segue ativo em file_purge_intents (matriz de tenancy).
    const rls = await migrator.query(
      `select relrowsecurity, relforcerowsecurity from pg_class
        where relname = 'file_purge_intents' and relnamespace = 'app'::regnamespace`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    // T-M1-01–T-M1-25 verdes: provado pela suíte integral (este arquivo não
    // os duplica); a recusa cross-org de F1 acima é a sonda de regressão.
  });

  it('D2-extra: recusa de job não-terminal — refused_non_terminal, sem intenção', async () => {
    for (const status of ['processing', 'queued', 'uploading', 'failed', 'canceled'] as const) {
      const s = await seedJob(A, {
        status,
        completedAt: status === 'failed' ? new Date().toISOString() : null,
        files: 1,
        suppressedRows: 1,
      });
      const out = await callGate(worker, A.org, s.job);
      expect(out).toMatchObject({ outcome: 'refused_non_terminal' });
      expect(await countIntents(A, s.job)).toBe(0);
    }
  });

  it('D2-extra: job inexistente ⇒ refused_job_not_found, sem intenção', async () => {
    const out = await callGate(worker, A.org, randomUUID());
    expect(out).toMatchObject({ outcome: 'refused_job_not_found', sqlstate: 'P0002' });
  });
});
