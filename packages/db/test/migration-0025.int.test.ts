import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { urls } from './env';

/**
 * Etapa 2.7c-5: testes da migration 0025 (padrão de
 * migration-0024.int.test.ts) — journal/snapshot + privilégios EFETIVOS
 * dos papéis reais (app/worker/monitor), positivos e negativos, e o
 * catálogo das funções controladas (SECURITY DEFINER, search_path fixo,
 * EXECUTE só onde especificado).
 */

const migrator = new pg.Client({ connectionString: urls.migrator });
const worker = new pg.Client({ connectionString: urls.worker });
const app = new pg.Client({ connectionString: urls.app });
const monitor = new pg.Client({ connectionString: urls.monitor });

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const readMigration = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');

const orgId = randomUUID();
const contactId = randomUUID();
let requestId: string;

async function expectDenied(fn: () => Promise<unknown>): Promise<void> {
  await expect(fn()).rejects.toMatchObject({ code: '42501' });
}

beforeAll(async () => {
  await Promise.all([migrator.connect(), worker.connect(), app.connect(), monitor.connect()]);
  // Org + solicitação semeadas como migrador (dono), com GUC da org.
  await migrator.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
  const creatorId = randomUUID();
  await migrator.query(`select set_config('app.user_id', $1, false)`, [creatorId]);
  await migrator.query(
    `insert into app.organizations (id, name, timezone, created_by)
     values ($1, 'Org 0025', 'America/Sao_Paulo', $2)`,
    [orgId, creatorId],
  );
  const { rows } = await migrator.query<{ id: string }>(
    `insert into app.erasure_requests
       (organization_id, contact_id, requested_by, reason_code, counts)
     values ($1, $2, $3, 'titular_request', '{}'::jsonb) returning id`,
    [orgId, contactId, randomUUID()],
  );
  requestId = rows[0]!.id;
  await migrator.query(`select app.refresh_pending_erasure_org()`);
});

afterAll(async () => {
  await migrator.query(`delete from app.erasure_requests where organization_id = $1`, [orgId]);
  await migrator.query(`delete from ops.pending_erasure_orgs where organization_id = $1`, [orgId]);
  await migrator.query(`delete from app.organizations where id = $1`, [orgId]);
  await Promise.allSettled([migrator.end(), worker.end(), app.end(), monitor.end()]);
});

describe('2.7c-5 — migration 0025 (journal/snapshot)', () => {
  it('journal: entrada 0025 com tag exata e when maior que o da 0024 (1796775275389)', async () => {
    const journal = JSON.parse(readMigration('meta/_journal.json')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.when).toBeGreaterThan(entries[i - 1]!.when);
    }
    const e25 = entries.find((e) => e.idx === 25)!;
    expect(e25).toMatchObject({ idx: 25, tag: '0025_etapa2_erasure_async' });
    expect(e25.when).toBeGreaterThan(1796775275389);
    const live = await migrator.query(
      `select created_at from drizzle.__drizzle_migrations where created_at = $1`,
      [e25.when],
    );
    expect(live.rowCount).toBe(1);
  });

  it('snapshot 0025 contém app.erasure_requests e ops.pending_erasure_orgs', () => {
    const snapshot = JSON.parse(readMigration('meta/0025_snapshot.json')) as {
      id: string;
      prevId: string;
      tables: Record<
        string,
        {
          columns: Record<string, unknown>;
          indexes: Record<string, { isUnique: boolean; where?: string }>;
          foreignKeys: Record<string, unknown>;
        }
      >;
    };
    const snap24 = JSON.parse(readMigration('meta/0024_snapshot.json')) as { id: string };
    expect(snapshot.prevId).toBe(snap24.id);
    const table = snapshot.tables['app.erasure_requests']!;
    expect(table).toBeDefined();
    expect(Object.keys(table.columns)).toEqual([
      'id',
      'organization_id',
      'contact_id',
      'requested_by',
      'reason_code',
      'request_ref',
      'counts',
      'purge_job_ids',
      'purge_jobs',
      'identities',
      'deleted_counts',
      'suppressions_ensured',
      'status',
      'phase',
      'closing_rounds',
      'attempts',
      'last_error',
      'completed_at',
      'created_at',
      'updated_at',
    ]);
    // contact_id SEM FK (§2.2.2): a única FK é a da organização.
    expect(Object.keys(table.foreignKeys)).toEqual([
      'erasure_requests_organization_id_organizations_id_fk',
    ]);
    const dedupe = table.indexes['erasure_requests_org_contact_active_idx']!;
    expect(dedupe.isUnique).toBe(true);
    expect(dedupe.where).toContain('pending');
    expect(snapshot.tables['ops.pending_erasure_orgs']).toBeDefined();
  });

  it('RLS habilitado e forçado em app.erasure_requests; registro em ops sem FORCE', async () => {
    const { rows } = await migrator.query(
      `select relname, relrowsecurity, relforcerowsecurity
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where (n.nspname = 'app' and c.relname = 'erasure_requests')
           or (n.nspname = 'ops' and c.relname = 'pending_erasure_orgs')
        order by relname`,
    );
    expect(rows).toEqual([
      { relname: 'erasure_requests', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'pending_erasure_orgs', relrowsecurity: true, relforcerowsecurity: false },
    ]);
  });
});

describe('2.7c-5 — migration 0025 (funções controladas no catálogo)', () => {
  const workerFunctions = [
    'async_erasure_refresh_identities',
    'async_erasure_suppressions',
    'async_erasure_staging',
    'async_erasure_deals',
    'async_erasure_records',
    'async_erasure_merge_purge_jobs',
    'async_erasure_closing',
    'record_async_erasure_audit',
    'async_erasure_finalize',
    'async_erasure_requeue',
    'list_pending_erasure_orgs',
  ];

  it('todas SECURITY DEFINER com search_path = app, pg_catalog', async () => {
    const { rows } = await migrator.query(
      `select p.proname, p.prosecdef, p.proconfig
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app'
          and (p.proname like 'async_erasure_%' or p.proname like 'erasure_async_%'
               or p.proname in ('record_async_erasure_audit',
                                'list_pending_erasure_orgs',
                                'refresh_pending_erasure_org'))
        order by p.proname`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(workerFunctions.length + 5);
    for (const row of rows) {
      expect(row.prosecdef, row.proname).toBe(true);
      expect(row.proconfig, row.proname).toContain('search_path=app, pg_catalog');
    }
  });

  it('EXECUTE das fases só para retorna_worker; helpers internos para nenhum papel', async () => {
    for (const name of workerFunctions) {
      const { rows } = await migrator.query(
        `select has_function_privilege('retorna_worker', p.oid, 'EXECUTE') as worker,
                has_function_privilege('retorna_app', p.oid, 'EXECUTE') as app,
                has_function_privilege('retorna_monitor', p.oid, 'EXECUTE') as monitor,
                has_function_privilege('public', p.oid, 'EXECUTE') as pub
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'app' and p.proname = $1`,
        [name],
      );
      expect(rows[0], name).toEqual({ worker: true, app: false, monitor: false, pub: false });
    }
    const { rows: helpers } = await migrator.query(
      `select p.proname,
              has_function_privilege('retorna_worker', p.oid, 'EXECUTE') as worker,
              has_function_privilege('retorna_app', p.oid, 'EXECUTE') as app
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname like 'erasure_async_%'`,
    );
    expect(helpers.length).toBeGreaterThanOrEqual(5);
    for (const h of helpers) {
      expect(h.worker, h.proname).toBe(false);
      expect(h.app, h.proname).toBe(false);
    }
  });
  it('guarda de transição: trigger BEFORE UPDATE, função SECURITY INVOKER', async () => {
    // INVOKER de propósito: o current_user de quem executa o UPDATE
    // distingue função controlada (migrator) de SQL direto do worker.
    const { rows } = await migrator.query(
      `select t.tgname, p.prosecdef, p.proconfig
         from pg_trigger t
         join pg_class c on c.oid = t.tgrelid
         join pg_namespace n on n.oid = c.relnamespace
         join pg_proc p on p.oid = t.tgfoid
        where n.nspname = 'app' and c.relname = 'erasure_requests'
          and not t.tgisinternal`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].tgname).toBe('erasure_requests_transition_guard');
    expect(rows[0].prosecdef).toBe(false);
    expect(rows[0].proconfig).toContain('search_path=app, pg_catalog');
  });
});

describe('2.7c-5 — migration 0025 (privilégios efetivos por papel)', () => {
  it('worker: SELECT + UPDATE de estado; sem INSERT/DELETE nem colunas fora da lista', async () => {
    await worker.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    const seen = await worker.query(`select id, status from app.erasure_requests where id=$1`, [
      requestId,
    ]);
    expect(seen.rowCount).toBe(1);
    await worker.query(
      `update app.erasure_requests set attempts = attempts + 1, updated_at = now() where id=$1`,
      [requestId],
    );
    await expectDenied(() =>
      worker.query(
        `insert into app.erasure_requests
           (organization_id, contact_id, requested_by, reason_code, counts)
         values ($1, $2, $3, 'titular_request', '{}'::jsonb)`,
        [orgId, randomUUID(), randomUUID()],
      ),
    );
    await expectDenied(() =>
      worker.query(`delete from app.erasure_requests where id=$1`, [requestId]),
    );
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set identities='{}'::jsonb where id=$1`, [
        requestId,
      ]),
    );
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set purge_job_ids='{}' where id=$1`, [requestId]),
    );
    // Guarda do status (auditorias da PR #29): fase/contagens/conclusão
    // sem grant; concluir/falhar por SQL direto recusado pela guarda de
    // transição (esconderia a solicitação do M8 sem apagar nada).
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set phase='closing' where id=$1`, [requestId]),
    );
    await expectDenied(() =>
      worker.query(
        `update app.erasure_requests set deleted_counts='{"permissions":999}'::jsonb where id=$1`,
        [requestId],
      ),
    );
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set suppressions_ensured=999 where id=$1`, [
        requestId,
      ]),
    );
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set completed_at=now() where id=$1`, [requestId]),
    );
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set status='completed' where id=$1`, [requestId]),
    );
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set status='failed' where id=$1`, [requestId]),
    );
    await expectDenied(() =>
      worker.query(`update app.erasure_requests set status='processing' where id=$1`, [requestId]),
    );
    // Registro de erro transitório segue permitido (pending→pending).
    await worker.query(
      `update app.erasure_requests
          set attempts = attempts + 1, last_error = '57014', status = 'pending',
              updated_at = now()
        where id=$1`,
      [requestId],
    );
    // Descoberta sem GUC (registro derivado).
    const orgs = await worker.query(
      `select organization_id from app.list_pending_erasure_orgs() where organization_id=$1`,
      [orgId],
    );
    expect(orgs.rowCount).toBe(1);
  });

  it('app: SELECT + INSERT; sem UPDATE/DELETE', async () => {
    await app.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    const seen = await app.query(`select id from app.erasure_requests where id=$1`, [requestId]);
    expect(seen.rowCount).toBe(1);
    await expectDenied(() =>
      app.query(`update app.erasure_requests set status='completed' where id=$1`, [requestId]),
    );
    await expectDenied(() =>
      app.query(`delete from app.erasure_requests where id=$1`, [requestId]),
    );
  });

  it('monitor (M8): só (status, created_at), leitura global sem GUC', async () => {
    const m8 = await monitor.query(
      `select min(created_at) as oldest, count(*)::int as n from app.erasure_requests
        where status in ('pending','processing')`,
    );
    expect(m8.rows[0].n).toBeGreaterThanOrEqual(1);
    // Com GUC definido, a negação é do grant de coluna (42501); sem GUC a
    // policy por org levantaria RETORNA_TENANT_CONTEXT_MISSING antes.
    await monitor.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await expectDenied(() => monitor.query(`select id from app.erasure_requests`));
    await expectDenied(() => monitor.query(`select contact_id from app.erasure_requests`));
    await expectDenied(() => monitor.query(`select identities from app.erasure_requests`));
    await expectDenied(() =>
      monitor.query(`update app.erasure_requests set status='completed' where id=$1`, [requestId]),
    );
  });

  it('dedupe: segunda solicitação ativa para o mesmo contato viola a UNIQUE parcial', async () => {
    await expect(
      migrator.query(
        `insert into app.erasure_requests
           (organization_id, contact_id, requested_by, reason_code, counts)
         values ($1, $2, $3, 'titular_request', '{}'::jsonb)`,
        [orgId, contactId, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
