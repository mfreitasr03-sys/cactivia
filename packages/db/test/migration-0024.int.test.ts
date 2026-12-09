import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { urls } from './env';

/**
 * Etapa 2.7c-3, G-21/G-22: testes da migration 0024 (padrão de
 * migration-0023.int.test.ts) — journal/snapshot + privilégios EFETIVOS
 * do papel real `retorna_monitor` (positivas e negativas).
 *
 * As consultas M1–M7 são as mesmas que o executor roda (os grants da parte
 * `pgboss` da matriz vivem em packages/db/scripts/migrate.ts, não na
 * migration — o schema `pgboss` só existe depois do `boss.start()`).
 *
 * Sem reexecução do arquivo 0024: ao contrário da 0023, o arquivo tem
 * `CREATE TABLE` sem `IF NOT EXISTS` — re-rodá-lo falha por desenho
 * ("relation already exists"); o journal + snapshot cobrem a
 * rastreabilidade, e a reexecução segura não é propriedade desta migration.
 */

const migrator = new pg.Client({ connectionString: urls.migrator });
const monitor = new pg.Client({ connectionString: urls.monitor });

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const readMigration = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');

const SWEEP_QUEUE = 'retorna-file-purge-sweep';
const orgId = randomUUID();
let failedJobId: string;
let warningId: string;
let stateRunId: string;

async function expectDenied(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
    expect.unreachable(`${name}: esperado 42501, mas a consulta foi permitida`);
  } catch (e) {
    expect((e as { code?: string }).code).toBe('42501');
  }
}

beforeAll(async () => {
  await migrator.connect();
  await monitor.connect();
  // Semeadura como migrador (dono): o monitor só lê o que os grants permitem.
  await migrator.query(
    `insert into ops.pending_purge_orgs (organization_id, oldest_pending_at, pending_jobs)
     values ($1, now() - interval '90 minutes', 2)`,
    [orgId],
  );
  const completed = await migrator.query<{ id: string }>(
    `insert into pgboss.job (name, data, state, created_on, started_on, completed_on)
     values ($1, '{}'::jsonb, 'completed', now(), now(), now()) returning id`,
    [SWEEP_QUEUE],
  );
  void completed;
  const failed = await migrator.query<{ id: string }>(
    `insert into pgboss.job (name, data, state, created_on, started_on, completed_on, output)
     values ($1, '{}'::jsonb, 'failed', now(), now(), now(), '{"error":"boom"}'::jsonb)
     returning id`,
    [SWEEP_QUEUE],
  );
  failedJobId = failed.rows[0]!.id;
  await migrator.query(
    `insert into pgboss.job (name, data, state, created_on)
     values ($1, '{}'::jsonb, 'created', now() - interval '2 hours')`,
    [SWEEP_QUEUE],
  );
  await migrator.query(
    `insert into pgboss.instance
       (id, host, pid, version, node_version, application_name, heartbeat_seconds,
        supervise, schedule, migrate, persist_queue_stats, persist_warnings,
        workers, config, started_on, heartbeat_on)
     values (gen_random_uuid(), 'test-host', 1234, '12.41.0', 'v22.0.0',
             'retorna-worker', 30, false, false, false, true, true,
             '[]'::jsonb, '{}'::jsonb, now(), now())`,
  );
  const warning = await migrator.query<{ id: string }>(
    `insert into pgboss.warning (type, message, data)
     values ('clock_skew', 'relógio adiantado', '{"delta_ms": 5000}'::jsonb) returning id`,
  );
  warningId = warning.rows[0]!.id;
  const state = await migrator.query<{ run_id: string }>(
    `insert into ops.monitor_check_runs (checked_at, verdict, checks, heartbeat_pinged, alert_due)
     values (now(), 'ok', '{}'::jsonb, null, false) returning run_id`,
  );
  stateRunId = state.rows[0]!.run_id;
});

afterAll(async () => {
  await migrator.query(`delete from ops.pending_purge_orgs where organization_id = $1`, [orgId]);
  await migrator.query(`delete from pgboss.job where name = $1`, [SWEEP_QUEUE]);
  await migrator.query(`delete from pgboss.warning where id = $1`, [warningId]);
  await migrator.query(`delete from pgboss.instance where application_name = 'retorna-worker'`);
  await migrator.query(`delete from ops.monitor_check_runs where run_id = $1`, [stateRunId]);
  await Promise.allSettled([monitor.end(), migrator.end()]);
});

describe('G-21/G-22 — migration 0024 (journal/snapshot)', () => {
  it('T-0024-01: journal — entrada 0024 com tag exata e when maior que o da 0023', async () => {
    const journal = JSON.parse(readMigration('meta/_journal.json')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.when).toBeGreaterThan(entries[i - 1]!.when);
    }
    const e24 = entries.find((e) => e.idx === 24)!;
    expect(e24).toMatchObject({ idx: 24, tag: '0024_etapa2_monitor_g21_g22' });
    expect(e24.when).toBeGreaterThan(1796725297165); // when da 0023
    const live = await migrator.query(
      `select created_at from drizzle.__drizzle_migrations where created_at = $1`,
      [e24.when],
    );
    expect(live.rowCount).toBe(1);
  });

  it('T-0024-02: snapshot 0024 contém ops.monitor_check_runs com as 7 colunas', async () => {
    const snapshot = JSON.parse(readMigration('meta/0024_snapshot.json')) as {
      id: string;
      prevId: string;
      tables: Record<string, { columns: Record<string, unknown> }>;
    };
    const snap23 = JSON.parse(readMigration('meta/0023_snapshot.json')) as { id: string };
    expect(snapshot.prevId).toBe(snap23.id);
    const table = snapshot.tables['ops.monitor_check_runs']!;
    expect(table).toBeDefined();
    expect(Object.keys(table.columns)).toEqual([
      'run_id',
      'checked_at',
      'verdict',
      'checks',
      'heartbeat_pinged',
      'alert_due',
      'created_at',
    ]);
  });
});

describe('G-21/G-22 — migration 0024 (privilégios como retorna_monitor)', () => {
  it('M1: list_pending_purge_orgs() — vê a linha semeada', async () => {
    const { rows } = await monitor.query(
      `select organization_id as "organizationId",
              oldest_pending_at as "oldestPendingAt",
              pending_jobs as "pendingJobs"
         from app.list_pending_purge_orgs()`,
    );
    expect(rows).toContainEqual(expect.objectContaining({ organizationId: orgId, pendingJobs: 2 }));
    expect(new Date(rows[0]!.oldestPendingAt as string).getTime()).toBeLessThan(
      Date.now() - 80 * 60 * 1000,
    );
  });

  it('M2: profundidade da fila + job travado mais antigo', async () => {
    const { rows } = await monitor.query(
      `select state, count(*)::int as count from pgboss.job
        where name = $1 group by state order by state`,
      [SWEEP_QUEUE],
    );
    const byState = Object.fromEntries(rows.map((r) => [r.state, r.count])) as Record<
      string,
      number
    >;
    expect(byState['completed']).toBeGreaterThanOrEqual(1);
    expect(byState['failed']).toBeGreaterThanOrEqual(1);
    expect(byState['created']).toBeGreaterThanOrEqual(1);
    const stuck = await monitor.query<{ oldest: string | null }>(
      `select min(created_on) as oldest from pgboss.job
        where name = $1 and state in ('created', 'active')`,
      [SWEEP_QUEUE],
    );
    expect(stuck.rows[0]!.oldest).not.toBeNull();
    expect(new Date(stuck.rows[0]!.oldest as string).getTime()).toBeLessThan(
      Date.now() - 60 * 60 * 1000,
    );
  });

  it('M3: jobs de sweep em failed (com output, sem data)', async () => {
    const { rows } = await monitor.query(
      `select id, created_on as "createdOn", output from pgboss.job
        where name = $1 and state = 'failed' order by created_on desc limit 10`,
      [SWEEP_QUEUE],
    );
    expect(rows.map((r) => r.id)).toContain(failedJobId);
  });

  it('M4: último sucesso + existência do schedule', async () => {
    const { rows } = await monitor.query(
      `select (select max(completed_on) from pgboss.job
                where name = $1 and state = 'completed') as "lastCompletedOn",
              exists(select 1 from pgboss.schedule
                      where name = $1) as "scheduleExists"`,
      [SWEEP_QUEUE],
    );
    expect(rows[0]!.lastCompletedOn).not.toBeNull();
    expect(rows[0]!.scheduleExists).toBe(true);
  });

  it('M5: heartbeat do worker (sem workers/metrics/config/host/pid)', async () => {
    const { rows } = await monitor.query(
      `select max(heartbeat_on) as "lastHeartbeat",
              count(*)::int as "instanceCount",
              (select heartbeat_seconds from pgboss.instance
                where application_name = 'retorna-worker' and stopped_on is null
                order by heartbeat_on desc nulls last limit 1) as "heartbeatSeconds"
         from pgboss.instance
        where application_name = 'retorna-worker' and stopped_on is null`,
    );
    expect(rows[0]).toMatchObject({
      heartbeatSeconds: 30,
    });
    // >= 1 (não exatamente 1): outro arquivo pode ter deixado uma
    // instância viva semeada (o reset do monitor limpa só no beforeEach
    // dele); o que importa é que a semeada aqui é visível, com o
    // heartbeat_seconds lido da linha mais recente.
    expect(rows[0]!.instanceCount).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.lastHeartbeat).not.toBeNull();
  });

  it('M6: warnings clock_skew na janela (sem message)', async () => {
    const { rows } = await monitor.query(
      `select type, created_on as "createdOn", data from pgboss.warning
        where type = 'clock_skew'
          and created_on > now() - make_interval(mins => $1)
        order by created_on desc`,
      [60],
    );
    expect(rows.map((r) => r.type)).toContain('clock_skew');
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });

  it('M7: enumeração de orgs (D-4) + consulta erased-com-GUC; FLAG 1 — current_organization_id() retorna o GUC', async () => {
    // A policy organizations_monitor_select (USING true) permite enumerar.
    const orgs = await monitor.query(`select id from app.organizations order by id`);
    expect(Array.isArray(orgs.rows)).toBe(true);
    // FLAG 1: a função de contexto é executável e retorna o GUC setado.
    await monitor.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    try {
      const cur = await monitor.query(`select app.current_organization_id() as id`);
      expect(cur.rows[0]!.id).toBe(orgId);
      // A consulta M7 (audit_log + file_purge_intents sob o GUC) executa —
      // as policies chamam current_organization_id(), que exige o EXECUTE.
      const erased = await monitor.query(
        `select a.entity_id as "contactId", a.created_at as "erasedAt",
                a.metadata ->> 'requestRef' as "requestRef"
           from app.audit_log a
          where a.action = 'contact.erased' and a.entity_type = 'contact'
            and not exists (
              select 1 from app.file_purge_intents i
               where i.erased_contact_id = a.entity_id::uuid
                 and i.source = 'erasure')
          order by a.created_at`,
      );
      expect(Array.isArray(erased.rows)).toBe(true);
    } finally {
      await monitor.query(`select set_config('app.organization_id', '', false)`);
    }
  });

  it('estado: INSERT + SELECT + UPDATE (heartbeat_pinged) + DELETE em ops.monitor_check_runs', async () => {
    const ins = await monitor.query<{ run_id: string }>(
      `insert into ops.monitor_check_runs (checked_at, verdict, checks, heartbeat_pinged, alert_due)
       values (now(), 'ok', '{}'::jsonb, null, false) returning run_id`,
    );
    const runId = ins.rows[0]!.run_id;
    const updated = await monitor.query(
      `update ops.monitor_check_runs set heartbeat_pinged = true where run_id = $1`,
      [runId],
    );
    expect(updated.rowCount).toBe(1);
    const read = await monitor.query<{ heartbeat_pinged: boolean }>(
      `select heartbeat_pinged from ops.monitor_check_runs where run_id = $1`,
      [runId],
    );
    expect(read.rows[0]!.heartbeat_pinged).toBe(true);
    const deleted = await monitor.query(`delete from ops.monitor_check_runs where run_id = $1`, [
      runId,
    ]);
    expect(deleted.rowCount).toBe(1);
  });

  it('negativas: 42501 nas colunas/tabelas fora da matriz mínima', async () => {
    // Com contexto de tenant setado: sem ele, as policies que chamam
    // app.current_organization_id() levantam P0001 antes da checagem de
    // privilégio — e a negativa testada aqui é o grant, não o contexto.
    await monitor.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    try {
      await expectDenied('pgboss.job.data', () =>
        monitor.query(`select data from pgboss.job limit 1`),
      );
      await expectDenied('app.organizations.name', () =>
        monitor.query(`select name from app.organizations limit 1`),
      );
      await expectDenied('app.contacts', () => monitor.query(`select * from app.contacts limit 1`));
      await expectDenied('app.audit_log.actor_id', () =>
        monitor.query(`select actor_id from app.audit_log limit 1`),
      );
      await expectDenied('pgboss.warning.message', () =>
        monitor.query(`select message from pgboss.warning limit 1`),
      );
      await expectDenied('pgboss.instance.workers', () =>
        monitor.query(`select workers from pgboss.instance limit 1`),
      );
      await expectDenied('UPDATE de verdict', () =>
        monitor.query(`update ops.monitor_check_runs set verdict = 'breach' where run_id = $1`, [
          stateRunId,
        ]),
      );
      await expectDenied('INSERT em app.audit_log', () =>
        monitor.query(
          `insert into app.audit_log (organization_id, actor_type, action)
           values ($1, 'system', 'test.negado')`,
          [orgId],
        ),
      );
    } finally {
      await monitor.query(`select set_config('app.organization_id', '', false)`);
    }
  });
});
