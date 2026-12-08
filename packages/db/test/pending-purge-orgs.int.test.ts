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
 * Etapa 2.7c-3, B1/X1: mecanismo de descoberta de orgs (D-B1-2, alternativa C).
 * T-B1-2-T1–T5 (especificação §5.6.6) + condições 1–8 de §14.4 na parte de
 * banco. Prova por sonda viva no banco de testes (estilo T-M1-12/T-M1-23),
 * nunca só por catálogo.
 *
 * Nota de fixture: inserir intenções diretamente (como `insertIntent` faz)
 * NÃO chama a manutenção — só W1/G1/F1 a chamam. É exatamente o que permite
 * simular intenções preexistentes à 0023 (registro vazio) e testar a
 * reconciliação.
 */

const app = createDatabase(urls.app, 'test-pending-purge-app');
const worker = createDatabase(urls.worker, 'test-pending-purge-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });
const rawApp = new pg.Client({ connectionString: urls.app });
const rawWorker = new pg.Client({ connectionString: urls.worker });

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const readMigration = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');

const RLS_GUARD_SQL = `
  select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'app' and c.relkind in ('r','p')
    and not (c.relrowsecurity and c.relforcerowsecurity)
  order by 1`;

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

/** Descoberta SEM contexto de tenant (o tique não tem GUC). */
async function discover(db: typeof worker | typeof app) {
  const { rows } = await db.execute<{
    organizationId: string;
    oldestPendingAt: string;
    pendingJobs: number;
  }>(sql`select organization_id as "organizationId",
                oldest_pending_at as "oldestPendingAt",
                pending_jobs as "pendingJobs"
           from app.list_pending_purge_orgs()`);
  return rows;
}

/** Manutenção como o app (W1), sob GUC da org. */
async function refresh(db: typeof app, org: string) {
  const rows = await withTenant(db, org, async (tx) => {
    const r = (await tx.execute(sql`select app.refresh_pending_purge_org() as outcome`)) as {
      rows: { outcome: Record<string, unknown> }[];
    };
    return r.rows;
  });
  return rows[0]!.outcome as { outcome: string; pending_jobs: number };
}

/** Linha do registro lida pelo migrador (dono da tabela em `ops`). */
async function registryRow(org: string) {
  const r = await migrator.query(
    `select oldest_pending_at as "oldestPendingAt", pending_jobs as "pendingJobs"
       from ops.pending_purge_orgs where organization_id = $1`,
    [org],
  );
  return (r.rows[0] as { oldestPendingAt: string; pendingJobs: number } | undefined) ?? null;
}

/** Agregado real recomputado a partir das intenções (migrador, com GUC). */
async function realAggregate(org: string) {
  await migrator.query('begin');
  try {
    await migrator.query(`select set_config('app.organization_id', $1, true)`, [org]);
    const r = await migrator.query(
      `select min(created_at) as "oldestPendingAt",
              count(distinct import_job_id)::int as "pendingJobs"
         from app.file_purge_intents where status = 'pending' and organization_id = $1`,
      [org],
    );
    await migrator.query('commit');
    return r.rows[0] as { oldestPendingAt: string | null; pendingJobs: number };
  } catch (e) {
    await migrator.query('rollback');
    throw e;
  }
}

async function callF1(db: typeof worker, org: string, job: string) {
  const r = (await withTenant(db, org, (tx) =>
    tx.execute(sql`select app.purge_import_job_files(${job}) as outcome`),
  )) as { rows: { outcome: Record<string, unknown> }[] };
  return r.rows[0]!.outcome;
}

let A: OrgFixture;
let B: OrgFixture;
let C: OrgFixture;
let jobA: JobSeed;
let jobB: JobSeed;
let intentA: string;

beforeAll(async () => {
  await migrator.connect();
  await rawApp.connect();
  await rawWorker.connect();
  const [orgA, orgB, orgC, userA, userB, userC] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  A = { org: orgA, user: userA, dataSource: '', profile: '' };
  B = { org: orgB, user: userB, dataSource: '', profile: '' };
  C = { org: orgC, user: userC, dataSource: '', profile: '' };
  await createOrg(orgA, userA);
  await createOrg(orgB, userB);
  await createOrg(orgC, userC);
  await createDataSourceAndProfile(A);
  await createDataSourceAndProfile(B);
  await createDataSourceAndProfile(C);
  jobA = await seedJob(A, {
    status: 'completed',
    completedAt: new Date().toISOString(),
    files: 2,
    rows: 2,
  });
  jobB = await seedJob(B, {
    status: 'completed',
    completedAt: new Date().toISOString(),
    files: 1,
    rows: 1,
  });
  await seedJob(C, { status: 'completed', completedAt: new Date().toISOString() });
  intentA = await insertIntent(A, jobA.job, { filesPresent: 2, stagingRows: 2 });
  await insertIntent(B, jobB.job, { filesPresent: 1, stagingRows: 1 });
  // A é a `pending` mais antiga: retroage o created_at da intenção.
  await migrator.query('begin');
  await migrator.query(`select set_config('app.organization_id', $1, true)`, [A.org]);
  await migrator.query(
    `update app.file_purge_intents set created_at = now() - interval '1 hour' where id = $1`,
    [intentA],
  );
  await migrator.query('commit');
  // A manutenção (como W1 a chamaria) popula o registro das duas orgs.
  await refresh(app, A.org);
  await refresh(app, B.org);
});

afterAll(async () => {
  await rawWorker.end();
  await rawApp.end();
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

describe('B1/X1 — descoberta de orgs (D-B1-2, alternativa C)', () => {
  it('T-B1-2-T1: descoberta cross-tenant viva — duas orgs, ordem da mais antiga, sem GUC', async () => {
    const rows = await discover(worker);
    const found = rows.filter((r) => [A.org, B.org, C.org].includes(r.organizationId));
    expect(found.map((r) => r.organizationId)).toEqual([A.org, B.org]);
    expect(found[0]!.pendingJobs).toBe(1);
    expect(found[1]!.pendingJobs).toBe(1);
    // A é a mais antiga (created_at retroagido em 1h).
    expect(new Date(found[0]!.oldestPendingAt).getTime()).toBeLessThan(
      new Date(found[1]!.oldestPendingAt).getTime(),
    );
    // Org sem `pending` não é retornada.
    expect(rows.some((r) => r.organizationId === C.org)).toBe(false);
    // A descoberta retorna só agregados — nenhuma PII, nenhum request_ref.
    for (const r of found) {
      expect(Object.keys(r).sort()).toEqual(['oldestPendingAt', 'organizationId', 'pendingJobs']);
    }
  });

  it('T-B1-2-T2: auditoria do corpo SQL das duas funções', async () => {
    const m23 = readMigration('0023_etapa2_pending_purge_orgs.sql');
    const m21 = readMigration('0021_etapa2_file_purge_intents.sql');
    const m22 = readMigration('0022_etapa2_gate_purge_intent_function.sql');
    const body = (sqlText: string, name: string) => {
      const m = sqlText.match(
        new RegExp(
          `CREATE OR REPLACE FUNCTION ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\([^\\)]*\\)[\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`,
        ),
      );
      expect(m, `função ${name} presente`).not.toBeNull();
      return m![1]!;
    };
    const discoveryDef = m23.match(
      /CREATE OR REPLACE FUNCTION app\.list_pending_purge_orgs\(\)[\s\S]*?AS \$\$/,
    )![0];
    const discovery = body(m23, 'app.list_pending_purge_orgs');
    expect(discoveryDef).toMatch(/LANGUAGE sql STABLE/);
    expect(discoveryDef).toMatch(/SECURITY DEFINER/);
    expect(discoveryDef).toMatch(/SET search_path = app, pg_catalog/);
    expect(discovery).not.toMatch(/INSERT|UPDATE|DELETE|TRUNCATE|EXECUTE|format\(|quote_ident/);
    expect(discovery).toMatch(/FROM ops\.pending_purge_orgs/);
    expect(discovery).not.toMatch(/app\.file_purge_intents/);

    const maintenanceDef = m23.match(
      /CREATE OR REPLACE FUNCTION app\.refresh_pending_purge_org\(\)[\s\S]*?AS \$\$/,
    )![0];
    const maintenance = body(m23, 'app.refresh_pending_purge_org');
    expect(maintenanceDef).toMatch(/LANGUAGE plpgsql/);
    expect(maintenanceDef).toMatch(/SECURITY DEFINER/);
    expect(maintenanceDef).toMatch(/SET search_path = app, pg_catalog/);
    expect(maintenance).not.toMatch(/EXECUTE |format\(|quote_ident|quote_literal/);
    expect(maintenance).toMatch(/app\.current_organization_id\(\)/);
    expect(maintenance).toMatch(
      /pg_advisory_xact_lock\(hashtext\('pending_purge_org:' \|\| v_org::text\)\)/,
    );
    expect(maintenance).toMatch(/organization_id = v_org/);
    expect(maintenance).toMatch(/INSERT INTO ops\.pending_purge_orgs/);
    expect(maintenance).toMatch(/DELETE FROM ops\.pending_purge_orgs/);
    expect(maintenance).not.toMatch(/INSERT INTO app\.|UPDATE app\.|DELETE FROM app\./);

    // O CREATE OR REPLACE em F1/G1 só acrescenta a chamada à manutenção
    // (D-B1-2 §5.6.7): removida a chamada, os corpos são idênticos aos de
    // 0021/0022. Nenhuma outra linha muda.
    const stripCall = (text: string) =>
      text
        .replace(
          / {2}-- Passo 6 \(B1\/X1, migration 0023\):[\s\S]*? {2}PERFORM app\.refresh_pending_purge_org\(\);\n\n/,
          '',
        )
        .replace(
          / {2}-- Passo 7 \(B1\/X1, migration 0023\):[\s\S]*? {2}PERFORM app\.refresh_pending_purge_org\(\);\n\n/,
          '',
        );
    expect(stripCall(body(m23, 'app.purge_import_job_files'))).toBe(
      body(m21, 'app.purge_import_job_files'),
    );
    expect(stripCall(body(m23, 'app.record_gate_purge_intent'))).toBe(
      body(m22, 'app.record_gate_purge_intent'),
    );
    expect(m23.match(/PERFORM app\.refresh_pending_purge_org\(\);/g)).toHaveLength(2);
  });

  it('T-B1-2-T3: privilégios efetivos em catálogo (método de T-M1-25)', async () => {
    const roles = await migrator.query(
      `select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolinherit
         from pg_roles where rolname in ('retorna_migrator', 'retorna_app', 'retorna_worker')
         order by rolname`,
    );
    for (const r of roles.rows) {
      expect(r).toEqual({
        rolname: r.rolname,
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolinherit: false,
      });
    }
    const r = await migrator.query(
      `select has_table_privilege('retorna_app', 'ops.pending_purge_orgs', 'SELECT') as app_sel,
              has_table_privilege('retorna_app', 'ops.pending_purge_orgs', 'INSERT') as app_ins,
              has_table_privilege('retorna_app', 'ops.pending_purge_orgs', 'UPDATE') as app_upd,
              has_table_privilege('retorna_app', 'ops.pending_purge_orgs', 'DELETE') as app_del,
              has_table_privilege('retorna_worker', 'ops.pending_purge_orgs', 'SELECT') as worker_sel,
              has_table_privilege('retorna_worker', 'ops.pending_purge_orgs', 'INSERT') as worker_ins,
              has_table_privilege('retorna_worker', 'ops.pending_purge_orgs', 'UPDATE') as worker_upd,
              has_table_privilege('retorna_worker', 'ops.pending_purge_orgs', 'DELETE') as worker_del,
              has_function_privilege('retorna_worker', 'app.list_pending_purge_orgs()', 'EXECUTE') as worker_disc,
              has_function_privilege('retorna_worker', 'app.refresh_pending_purge_org()', 'EXECUTE') as worker_maint,
              has_function_privilege('retorna_app', 'app.list_pending_purge_orgs()', 'EXECUTE') as app_disc,
              has_function_privilege('retorna_app', 'app.refresh_pending_purge_org()', 'EXECUTE') as app_maint,
              (select count(*) from pg_proc p, lateral aclexplode(p.proacl) a
                where p.proname in ('list_pending_purge_orgs', 'refresh_pending_purge_org')
                  and p.pronamespace = 'app'::regnamespace
                  and a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
              (select count(*) from pg_class c, lateral aclexplode(c.relacl) a
                where c.relname = 'pending_purge_orgs' and c.relnamespace = 'ops'::regnamespace
                  and a.grantee = 0) as public_table_acl`,
    );
    expect(r.rows[0]).toEqual({
      app_sel: false,
      app_ins: false,
      app_upd: false,
      app_del: false,
      worker_sel: false,
      worker_ins: false,
      worker_upd: false,
      worker_del: false,
      worker_disc: true,
      worker_maint: false,
      app_disc: false,
      app_maint: true,
      public_exec: '0',
      public_table_acl: '0',
    });
  });

  it('T-B1-2-T4: forma da tabela-registro + consistência registro × intenções', async () => {
    // Forma: schema `ops`, ENABLE sem FORCE, policy presente, guarda global verde.
    const shape = await migrator.query(
      `select (select relrowsecurity and not relforcerowsecurity from pg_class
                where relname = 'pending_purge_orgs' and relnamespace = 'ops'::regnamespace) as rls_enabled_not_forced,
              (select count(*) from pg_policies where schemaname = 'ops' and tablename = 'pending_purge_orgs') as policies,
              (select pg_get_userbyid(relowner) from pg_class
                where relname = 'pending_purge_orgs' and relnamespace = 'ops'::regnamespace) as table_owner,
              (select pg_get_userbyid(proowner) from pg_proc
                where proname = 'list_pending_purge_orgs' and pronamespace = 'app'::regnamespace) as discovery_owner,
              (select pg_get_userbyid(proowner) from pg_proc
                where proname = 'refresh_pending_purge_org' and pronamespace = 'app'::regnamespace) as maintenance_owner`,
    );
    expect(shape.rows[0]).toEqual({
      rls_enabled_not_forced: true,
      policies: '1',
      table_owner: 'retorna_migrator',
      discovery_owner: 'retorna_migrator',
      maintenance_owner: 'retorna_migrator',
    });
    const guard = await migrator.query(RLS_GUARD_SQL);
    expect(guard.rows).toEqual([]);

    // Consistência em dois tenants: registro × agregado real das intenções.
    for (const f of [A, B]) {
      const row = await registryRow(f.org);
      const agg = await realAggregate(f.org);
      expect(row).not.toBeNull();
      expect(row!.pendingJobs).toBe(agg.pendingJobs);
      expect(new Date(row!.oldestPendingAt).getTime()).toBe(
        new Date(agg.oldestPendingAt!).getTime(),
      );
    }

    // F1 (caminho purgado) limpa o registro da org na mesma transação.
    const purged = await callF1(worker, A.org, jobA.job);
    expect(purged.outcome).toBe('purged');
    expect(await registryRow(A.org)).toBeNull();
    // Reexecução no-op: F1 recusa, registro segue ausente.
    const again = await callF1(worker, A.org, jobA.job);
    expect(again.outcome).toBe('refused_unconfirmed');
    expect(await registryRow(A.org)).toBeNull();

    // not_applicable também limpa o registro.
    const empty = await seedJob(B, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    await insertIntent(B, empty.job);
    await refresh(app, B.org);
    expect((await registryRow(B.org))!.pendingJobs).toBe(2);
    const na = await callF1(worker, B.org, empty.job);
    expect(na.outcome).toBe('purged');
    expect(na.intentsNotApplicable).toBe(1);
    expect((await registryRow(B.org))!.pendingJobs).toBe(1);

    // Escrita perdida: apaga a linha do registro e o recompute a restaura.
    await migrator.query(`delete from ops.pending_purge_orgs where organization_id = $1`, [B.org]);
    expect(await registryRow(B.org)).toBeNull();
    const out = await refresh(app, B.org);
    expect(out.outcome).toBe('refreshed');
    expect(out.pending_jobs).toBe(1);
    const restored = await registryRow(B.org);
    const aggB = await realAggregate(B.org);
    expect(restored!.pendingJobs).toBe(aggB.pendingJobs);
  });

  it('T-B1-2-T5: contratos de GUC — descoberta sem GUC retorna; manutenção sem GUC lança sem escrever', async () => {
    // Descoberta sem GUC (worker, cliente cru): retorna os agregados.
    const { rows } = await rawWorker.query('select * from app.list_pending_purge_orgs()');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]).toHaveProperty('organization_id');
    expect(rows[0]).toHaveProperty('oldest_pending_at');
    expect(rows[0]).toHaveProperty('pending_jobs');

    // Descoberta como app: negada por falta de EXECUTE.
    await expect(rawApp.query('select * from app.list_pending_purge_orgs()')).rejects.toThrow(
      /permission denied for function/,
    );
    // Manutenção como worker: negada por falta de EXECUTE.
    await expect(rawWorker.query('select app.refresh_pending_purge_org()')).rejects.toThrow(
      /permission denied for function/,
    );

    // Manutenção sem GUC (app, cliente cru): lança sem escrever nada.
    const before = await migrator.query(`select count(*)::int as n from ops.pending_purge_orgs`);
    await expect(rawApp.query('select app.refresh_pending_purge_org()')).rejects.toThrow(
      /RETORNA_TENANT_CONTEXT_MISSING/,
    );
    const after = await migrator.query(`select count(*)::int as n from ops.pending_purge_orgs`);
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);

    // A descoberta é só-leitura: duas chamadas não mudam o registro.
    const beforeRows = await migrator.query(
      `select organization_id, pending_jobs from ops.pending_purge_orgs order by organization_id`,
    );
    await discover(worker);
    await discover(worker);
    const afterRows = await migrator.query(
      `select organization_id, pending_jobs from ops.pending_purge_orgs order by organization_id`,
    );
    expect(afterRows.rows).toEqual(beforeRows.rows);

    // Nenhum DML direto: INSERT como worker falha.
    await expectDbError(
      withTenant(worker, B.org, (tx) =>
        tx.execute(
          sql`insert into ops.pending_purge_orgs (organization_id, oldest_pending_at, pending_jobs)
              values (${B.org}, now(), 99)`,
        ),
      ),
      /permission denied/,
    );
  });
});
