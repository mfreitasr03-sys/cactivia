import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { urls } from './env';

/**
 * Auditoria Pacote B (migration 0029): segunda barreira do banco com os
 * papéis reais — forja de intenção/solicitação por não-owner recusada,
 * metadata de auditoria fora da allowlist recusada, descoberta do
 * reconciliador só do worker, retenção parametrizada só do worker e
 * default privileges amplos revogados.
 */

const migrator = new pg.Client({ connectionString: urls.migrator });
const worker = new pg.Client({ connectionString: urls.worker });
const app = new pg.Client({ connectionString: urls.app });

const orgId = randomUUID();
const ownerId = randomUUID();
const viewerId = randomUUID();
const contactId = randomUUID();
let jobId: string;
let terminalRequestId: string;

async function asApp(userId: string, fn: () => Promise<unknown>): Promise<unknown> {
  await app.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
  await app.query(`select set_config('app.user_id', $1, false)`, [userId]);
  return fn();
}

beforeAll(async () => {
  await Promise.all([migrator.connect(), worker.connect(), app.connect()]);
  await migrator.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
  await migrator.query(`select set_config('app.user_id', $1, false)`, [ownerId]);
  await migrator.query(
    `insert into app.organizations (id, name, timezone, created_by)
     values ($1, 'Org 0029', 'America/Sao_Paulo', $2)`,
    [orgId, ownerId],
  );
  await migrator.query(
    `insert into app.memberships (organization_id, user_id, email, role, status) values
       ($1, $2, 'owner@x.test', 'owner', 'active'),
       ($1, $3, 'viewer@x.test', 'viewer', 'active')`,
    [orgId, ownerId, viewerId],
  );
  await migrator.query(
    `insert into app.contacts (id, organization_id, universe) values ($1, $2, 'lead')`,
    [contactId, orgId],
  );
  // data_sources_insert exige current_user = retorna_app (0007): semear
  // pelo papel app como owner, não pelo migrador.
  const ds = (await asApp(ownerId, () =>
    app.query<{ id: string }>(
      `insert into app.data_sources (organization_id, type, name, created_by)
       values ($1, 'csv', 'fonte', $2) returning id`,
      [orgId, ownerId],
    ),
  )) as { rows: { id: string }[] };
  const job = (await asApp(ownerId, () =>
    app.query<{ id: string }>(
      `insert into app.import_jobs
         (organization_id, data_source_id, kind, created_by, status, file_sha256, created_at)
       values ($1, $2, 'contacts', $3, 'queued', $4, now() - interval '30 minutes')
       returning id`,
      [orgId, ds.rows[0]!.id, ownerId, 'a'.repeat(64)],
    ),
  )) as { rows: { id: string }[] };
  jobId = job.rows[0]!.id;
  const req = await migrator.query<{ id: string }>(
    `insert into app.erasure_requests
       (organization_id, contact_id, requested_by, reason_code, counts, identities,
        status, completed_at, updated_at)
     values ($1, $2, $3, 'titular_request', '{}'::jsonb,
             '{"emails":["a@b.test"]}'::jsonb, 'completed',
             now() - interval '400 days', now() - interval '400 days')
     returning id`,
    [orgId, contactId, ownerId],
  );
  terminalRequestId = req.rows[0]!.id;
});

afterAll(async () => {
  await migrator.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
  await migrator.query(`delete from app.erasure_requests where organization_id = $1`, [orgId]);
  await migrator.query(`delete from app.organizations where id = $1`, [orgId]);
  await Promise.allSettled([migrator.end(), worker.end(), app.end()]);
});

describe('Pacote B — segunda barreira (0029)', () => {
  it('viewer não forja intenção de expurgo nem solicitação de exclusão', async () => {
    await expect(
      asApp(viewerId, () =>
        app.query(
          `insert into app.file_purge_intents
             (organization_id, import_job_id, source, staging_rows_matched, files_present)
           values ($1, $2, 'erasure', 1, 1)`,
          [orgId, jobId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(viewerId, () =>
        app.query(
          `insert into app.erasure_requests
             (organization_id, contact_id, requested_by, reason_code, counts)
           values ($1, $2, $3, 'titular_request', '{}'::jsonb)`,
          [orgId, contactId, viewerId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('owner não forja requested_by de outro nem contato inexistente', async () => {
    await expect(
      asApp(ownerId, () =>
        app.query(
          `insert into app.erasure_requests
             (organization_id, contact_id, requested_by, reason_code, counts)
           values ($1, $2, $3, 'titular_request', '{}'::jsonb)`,
          [orgId, contactId, viewerId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(ownerId, () =>
        app.query(
          `insert into app.erasure_requests
             (organization_id, contact_id, requested_by, reason_code, counts)
           values ($1, $2, $3, 'titular_request', '{}'::jsonb)`,
          [orgId, randomUUID(), ownerId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('metadata de auditoria fora da allowlist é recusada; dentro, passa', async () => {
    await expect(
      asApp(ownerId, () =>
        app.query(
          `insert into app.audit_log (organization_id, actor_type, actor_id, action, metadata)
           values ($1, 'user', $2, 'import.created', '{"email":"a@b.test"}'::jsonb)`,
          [orgId, ownerId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await asApp(ownerId, () =>
      app.query(
        `insert into app.audit_log (organization_id, actor_type, actor_id, action, metadata)
         values ($1, 'user', $2, 'import.created', '{"kind":"contacts"}'::jsonb)`,
        [orgId, ownerId],
      ),
    );
  });

  it('descoberta do reconciliador: worker enxerga o queued velho; app não executa', async () => {
    const { rows } = await worker.query<{ import_job_id: string }>(
      `select import_job_id from app.list_queued_imports(100)`,
    );
    expect(rows.map((r) => r.import_job_id)).toContain(jobId);
    await expect(app.query(`select * from app.list_queued_imports(10)`)).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('default privileges do schema app sem concessão a app/worker', async () => {
    const { rows } = await migrator.query<{ defaclacl: string[] | null }>(
      `select d.defaclacl::text[] as defaclacl
         from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace
        where n.nspname = 'app'`,
    );
    const acl = rows.flatMap((r) => r.defaclacl ?? []).join(',');
    expect(acl).not.toContain('retorna_app=');
    expect(acl).not.toContain('retorna_worker=');
  });

  it('grants pg-boss mínimos: app não apaga job nem grava schedule; worker não apaga fila', async () => {
    await expect(app.query(`delete from pgboss.job where false`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      app.query(`insert into pgboss.schedule (name, cron) values ('x', '* * * * *')`),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(worker.query(`delete from pgboss.queue where false`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      app.query(`insert into pgboss.queue (name) values ('fila-forjada')`),
    ).rejects.toMatchObject({ code: '42501' });
    // Sem grant amplo em all tables (médio PR #52): worker não insere nem
    // apaga em version, e nenhuma tabela do schema fora da enumeração
    // (version/queue) aceita DELETE do worker além das operacionais.
    await expect(worker.query(`delete from pgboss.version where false`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      worker.query(`insert into pgboss.version (version) values (0)`),
    ).rejects.toMatchObject({ code: '42501' });
    // Funções DDL do pg-boss restritas: create_queue só do worker
    // (timekeeper no start), delete_queue/job_table_run* só do migrador,
    // nada via PUBLIC.
    const { rows: fnRows } = await migrator.query<{
      proname: string;
      worker: boolean;
      app: boolean;
    }>(
      `select p.proname,
              has_function_privilege('retorna_worker', p.oid, 'EXECUTE') as worker,
              has_function_privilege('retorna_app', p.oid, 'EXECUTE') as app
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'pgboss'`,
    );
    for (const fn of fnRows) {
      if (fn.proname === 'job_now' || fn.proname === 'job_table_format') {
        expect(fn.worker, fn.proname).toBe(true);
        expect(fn.app, fn.proname).toBe(true);
      } else if (fn.proname === 'create_queue') {
        expect(fn.worker, fn.proname).toBe(true);
        expect(fn.app, fn.proname).toBe(false);
      } else {
        expect(fn.worker, fn.proname).toBe(false);
        expect(fn.app, fn.proname).toBe(false);
      }
    }
    expect(fnRows.map((r) => r.proname)).toContain('create_queue');
  });

  it('worker faz o claim do timekeeper em version.cron_on, sem tocar a coluna version', async () => {
    // Regressão CI PR #52: revogar UPDATE em pgboss.version inteiro matava
    // o claim do timekeeper (UPDATE version SET cron_on) e nenhum tique de
    // schedule saía (timeouts B1). UPDATE só nas colunas de claim.
    const claim = await worker.query(
      `update pgboss.version set cron_on = cron_on returning cron_on`,
    );
    expect(claim.rowCount).toBe(1);
    await expect(worker.query(`update pgboss.version set version = version`)).rejects.toMatchObject(
      { code: '42501' },
    );
    await expect(app.query(`update pgboss.version set cron_on = cron_on`)).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('worker sem GUC de usuário expurga job terminal (F1 não avalia membership)', async () => {
    // Regressão CI PR #52: o AND sem curto-circuito avaliava
    // app.current_user_id() também para o worker (sem app.user_id) e todo
    // expurgo do varredor falhava com RETORNA_USER_CONTEXT_MISSING.
    const ds = (await asApp(ownerId, () =>
      app.query<{ id: string }>(
        `insert into app.data_sources (organization_id, type, name, created_by)
         values ($1, 'csv', 'fonte-expurgo', $2) returning id`,
        [orgId, ownerId],
      ),
    )) as { rows: { id: string }[] };
    const job = (await asApp(ownerId, () =>
      app.query<{ id: string }>(
        `insert into app.import_jobs
           (organization_id, data_source_id, kind, created_by, status, completed_at, file_sha256)
         values ($1, $2, 'contacts', $3, 'completed', now(), $4) returning id`,
        [orgId, ds.rows[0]!.id, ownerId, 'b'.repeat(64)],
      ),
    )) as { rows: { id: string }[] };
    const purgeJobId = job.rows[0]!.id;
    await asApp(ownerId, () =>
      app.query(
        `insert into app.file_purge_intents
           (organization_id, import_job_id, erased_contact_id, request_ref, source,
            staging_rows_matched, files_present, inconclusive)
         values ($1, $2, $3, 'req-0029', 'erasure', 0, 0, false)`,
        [orgId, purgeJobId, contactId],
      ),
    );
    await worker.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await worker.query(`select set_config('app.user_id', '', false)`);
    const { rows } = await worker.query<{ r: { outcome: string } }>(
      `select app.purge_import_job_files($1) as r`,
      [purgeJobId],
    );
    expect(rows[0]!.r.outcome).toBe('purged');
    // E a web sem membership owner/admin segue recusada.
    const job2 = (await asApp(ownerId, () =>
      app.query<{ id: string }>(
        `insert into app.import_jobs
           (organization_id, data_source_id, kind, created_by, status, completed_at, file_sha256)
         values ($1, $2, 'contacts', $3, 'completed', now(), $4) returning id`,
        [orgId, ds.rows[0]!.id, ownerId, 'c'.repeat(64)],
      ),
    )) as { rows: { id: string }[] };
    await asApp(ownerId, () =>
      app.query(
        `insert into app.file_purge_intents
           (organization_id, import_job_id, erased_contact_id, request_ref, source,
            staging_rows_matched, files_present, inconclusive)
         values ($1, $2, $3, 'req-0029b', 'erasure', 0, 0, false)`,
        [orgId, job2.rows[0]!.id, contactId],
      ),
    );
    const refused = (await asApp(viewerId, () =>
      app.query<{ r: { outcome: string } }>(`select app.purge_import_job_files($1) as r`, [
        job2.rows[0]!.id,
      ]),
    )) as { rows: { r: { outcome: string } }[] };
    expect(refused.rows[0]!.r.outcome).toBe('refused_forbidden');
  });

  it('retenção parametrizada: só worker, prazo explícito, terminal velho removido', async () => {
    await expect(app.query(`select app.purge_erasure_requests(365)`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(worker.query(`select app.purge_erasure_requests(0)`)).rejects.toMatchObject({
      code: '22023',
    });
    const { rows } = await worker.query<{ r: { deleted: number } }>(
      `select app.purge_erasure_requests(365) as r`,
    );
    expect(rows[0]!.r.deleted).toBeGreaterThanOrEqual(1);
    const left = await migrator.query(`select id from app.erasure_requests where id = $1`, [
      terminalRequestId,
    ]);
    expect(left.rowCount).toBe(0);
  });
});
