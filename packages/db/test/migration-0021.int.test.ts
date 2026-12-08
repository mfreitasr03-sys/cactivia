import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { withTenant } from '../src/tenant';
import { seedCanonical, seedPolicy, type CanonicalSeed } from './canonical-seed';
import { urls } from './env';

/**
 * Etapa 2.7c-3, M1: testes da migration 0021 como um todo.
 * T-M1-19–T-M1-22 (os testes de comportamento estão em
 * file-purge-intents.int.test.ts).
 */

const app = createDatabase(urls.app, 'test-migration-0021-app');
const worker = createDatabase(urls.worker, 'test-migration-0021-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const readMigration = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');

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

let seed: CanonicalSeed;

beforeAll(async () => {
  await migrator.connect();
  const [org, user] = [randomUUID(), randomUUID()];
  await createOrg(org, user);
  seed = await seedCanonical(app, worker, org, user);
  await seedPolicy(app, worker, seed);
});

afterAll(async () => {
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

describe('M1 — migration 0021', () => {
  it('T-M1-19: migration sobre banco com histórico — dados existentes intocados', async () => {
    // O migrador é dono das tabelas, mas FORCE RLS exige contexto de tenant
    // para ler as tabelas de negócio: a contagem roda com o contexto da org.
    await migrator.query('begin');
    let counts: { rows: Record<string, string>[] };
    let job: { rows: { id: string; status: string }[] };
    try {
      await migrator.query(`select set_config('app.organization_id', $1, true)`, [seed.org]);
      counts = await migrator.query(
        `select (select count(*) from app.import_jobs where organization_id = $1) as jobs,
                (select count(*) from app.import_files where organization_id = $1) as files,
                (select count(*) from app.import_rows where organization_id = $1) as rows,
                (select count(*) from app.file_purge_intents where organization_id = $1) as intents,
                (select count(*) from app.suppression_entries where organization_id = $1) as suppressions`,
        [seed.org],
      );
      job = await migrator.query(`select id, status from app.import_jobs where id = $1`, [
        seed.job,
      ]);
      await migrator.query('commit');
    } catch (e) {
      await migrator.query('rollback');
      throw e;
    }
    // seedCanonical: 1 job + 1 file + 1 row; seedPolicy: +1 job (shaJob).
    expect(counts!.rows[0]).toEqual({
      jobs: '2',
      files: '1',
      rows: '1',
      intents: '0',
      suppressions: '1',
    });
    expect(job!.rows[0]!.id).toBe(seed.job);
    expect(job!.rows[0]!.status).toBe('uploading');
  });

  it('T-M1-20: reexecução segura — o arquivo 0021 roda de novo sem falha', async () => {
    const file = readMigration('0021_etapa2_file_purge_intents.sql');
    await migrator.query('begin');
    try {
      await migrator.query(file);
      await migrator.query('commit');
    } catch (e) {
      await migrator.query('rollback');
      throw e;
    }
    const objects = await migrator.query(
      `select (select count(*) from pg_class where relname = 'file_purge_intents' and relnamespace = 'app'::regnamespace) as table_exists,
              (select count(*) from pg_proc where proname = 'purge_import_job_files' and pronamespace = 'app'::regnamespace) as func_exists,
              (select count(*) from pg_policies where schemaname = 'app' and tablename = 'file_purge_intents') as policies,
              (select relrowsecurity and relforcerowsecurity from pg_class
                where relname = 'import_jobs' and relnamespace = 'app'::regnamespace) as jobs_rls`,
    );
    expect(objects.rows[0]).toEqual({
      table_exists: '1',
      func_exists: '1',
      policies: '4',
      jobs_rls: true,
    });
  });

  it('T-M1-21: journal monotônico — when 0021 > 1796687364144 e crescente', async () => {
    const journal = JSON.parse(readMigration('meta/_journal.json')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
    // A cauda do journal cresce com novas migrations (0022 em diante): o
    // teste pinava o total (22) e a última entrada (0021) e ficou obsoleto
    // na PR 2.7c-3b — o que ele garante é a entrada 0021 e a monotonicidade.
    expect(entries.length).toBeGreaterThanOrEqual(22);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.when).toBeGreaterThan(entries[i - 1]!.when);
    }
    const e21 = entries.find((e) => e.idx === 21)!;
    expect(e21).toMatchObject({ idx: 21, tag: '0021_etapa2_file_purge_intents' });
    expect(e21.when).toBeGreaterThan(1796687364144);
    const live = await migrator.query(
      `select created_at from drizzle.__drizzle_migrations where created_at = $1`,
      [e21.when],
    );
    expect(live.rowCount).toBe(1);
  });

  it('T-M1-22: snapshot 0021 consistente com schema.ts', async () => {
    const snapshot = JSON.parse(readMigration('meta/0021_snapshot.json')) as {
      id: string;
      prevId: string;
      tables: Record<
        string,
        {
          columns: Record<string, unknown>;
          uniqueConstraints: Record<string, { nullsNotDistinct: boolean; columns: string[] }>;
          foreignKeys: Record<
            string,
            { columnsFrom: string[]; columnsTo: string[]; onDelete: string }
          >;
          indexes: Record<string, unknown>;
          checkConstraints: Record<string, unknown>;
        }
      >;
    };
    const table = snapshot.tables['app.file_purge_intents']!;
    expect(table).toBeDefined();
    expect(Object.keys(table.columns)).toEqual([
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
    expect(table.uniqueConstraints['file_purge_intents_org_job_source_contact']).toEqual({
      name: 'file_purge_intents_org_job_source_contact',
      nullsNotDistinct: true,
      columns: ['organization_id', 'import_job_id', 'source', 'erased_contact_id'],
    });
    expect(table.foreignKeys['file_purge_intents_job_fk']).toMatchObject({
      columnsFrom: ['organization_id', 'import_job_id'],
      columnsTo: ['organization_id', 'id'],
      onDelete: 'cascade',
    });
    expect(
      table.foreignKeys['file_purge_intents_organization_id_organizations_id_fk'],
    ).toMatchObject({
      columnsFrom: ['organization_id'],
      columnsTo: ['id'],
      onDelete: 'cascade',
    });
    expect(Object.keys(table.indexes).sort()).toEqual([
      'file_purge_intents_org_job_status_idx',
      'file_purge_intents_org_status_created_idx',
    ]);
    expect(Object.keys(table.checkConstraints).sort()).toEqual([
      'file_purge_intents_attempts',
      'file_purge_intents_completed_files',
      'file_purge_intents_completed_rows',
      'file_purge_intents_files_present',
      'file_purge_intents_source',
      'file_purge_intents_staging_rows',
      'file_purge_intents_status',
    ]);
    const prev = JSON.parse(readMigration('meta/0020_snapshot.json')) as { id: string };
    expect(snapshot.prevId).toBe(prev.id);
  });
});
