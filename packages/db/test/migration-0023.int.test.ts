import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { urls } from './env';

/**
 * Etapa 2.7c-3, B1/X1: testes da migration 0023 como um todo (padrão de
 * T-M1-19–T-M1-22): journal, snapshot e reexecução segura. Os testes de
 * comportamento das funções vivem em pending-purge-orgs.int.test.ts
 * (T-B1-2-T1–T5).
 */

const migrator = new pg.Client({ connectionString: urls.migrator });

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const readMigration = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');

beforeAll(async () => {
  await migrator.connect();
});

afterAll(async () => {
  await migrator.end();
});

describe('B1/X1 — migration 0023', () => {
  it('T-0023-01: journal — entrada 0023 com tag exata e when maior que o da 0022', async () => {
    const journal = JSON.parse(readMigration('meta/_journal.json')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.when).toBeGreaterThan(entries[i - 1]!.when);
    }
    const e23 = entries.find((e) => e.idx === 23)!;
    expect(e23).toMatchObject({ idx: 23, tag: '0023_etapa2_pending_purge_orgs' });
    // `when` estritamente maior que o da 0022 (1796715844138) — nunca sintético.
    expect(e23.when).toBeGreaterThan(1796715844138);
    const live = await migrator.query(
      `select created_at from drizzle.__drizzle_migrations where created_at = $1`,
      [e23.when],
    );
    expect(live.rowCount).toBe(1);
  });

  it('T-0023-02: snapshot 0023 contém ops.pending_purge_orgs com as 4 colunas', async () => {
    const snapshot = JSON.parse(readMigration('meta/0023_snapshot.json')) as {
      id: string;
      prevId: string;
      tables: Record<string, { columns: Record<string, unknown> }>;
    };
    const snap22 = JSON.parse(readMigration('meta/0022_snapshot.json')) as { id: string };
    expect(snapshot.prevId).toBe(snap22.id);
    const table = snapshot.tables['ops.pending_purge_orgs']!;
    expect(table).toBeDefined();
    expect(Object.keys(table.columns)).toEqual([
      'organization_id',
      'oldest_pending_at',
      'pending_jobs',
      'updated_at',
    ]);
  });

  it('T-0023-03: reexecução segura — o arquivo 0023 roda de novo sem falha', async () => {
    const file = readMigration('0023_etapa2_pending_purge_orgs.sql');
    await migrator.query('begin');
    try {
      await migrator.query(file);
      await migrator.query('commit');
    } catch (e) {
      await migrator.query('rollback');
      throw e;
    }
    const objects = await migrator.query(
      `select (select count(*) from pg_class where relname = 'pending_purge_orgs' and relnamespace = 'ops'::regnamespace) as table_exists,
              (select count(*) from pg_proc where proname = 'list_pending_purge_orgs' and pronamespace = 'app'::regnamespace) as discovery_exists,
              (select count(*) from pg_proc where proname = 'refresh_pending_purge_org' and pronamespace = 'app'::regnamespace) as maintenance_exists,
              (select count(*) from pg_policies where schemaname = 'ops' and tablename = 'pending_purge_orgs') as policies,
              (select relrowsecurity and not relforcerowsecurity from pg_class
                where relname = 'pending_purge_orgs' and relnamespace = 'ops'::regnamespace) as rls_enabled_not_forced,
              (select count(*) from pg_proc where proname in ('purge_import_job_files', 'record_gate_purge_intent') and pronamespace = 'app'::regnamespace) as f1_g1_exist`,
    );
    expect(objects.rows[0]).toEqual({
      table_exists: '1',
      discovery_exists: '1',
      maintenance_exists: '1',
      policies: '1',
      rls_enabled_not_forced: true,
      f1_g1_exist: '2',
    });
  });
});
