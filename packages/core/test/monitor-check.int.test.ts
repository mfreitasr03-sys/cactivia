import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import http, { type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember, withTenant, type Database } from '@retorna/db';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { findErasedContactsWithoutIntent } from '../src/imports/purge';
import { runMonitorCheck, type MonitorCheckOutcome } from '../src/imports/monitor';
import { urls } from './env';

/**
 * G-21/G-22 — testes de aceitação T1–T10 do executor de monitoramento
 * (fechamento consolidado de precisão, §4) + não-mascaramento de M4.
 *
 * O executor roda de duas formas: em processo, via `runMonitorCheck` com o
 * papel real `retorna_monitor` (DATABASE_URL_MONITOR), e como subprocesso,
 * via o CLI `scripts/monitor-check.ts` (tsx) — o CLI é o caminho que
 * exercita exit code e sinais de kill. Os cenários de crash T3/T4 rodam
 * no fixture `test/fixtures/monitor-check-crash.ts` (SLOP-04b), que
 * injeta `onCheckpoint`; o CLI de produção não injeta callback.
 *
 * Isolamento: `beforeEach` restaura o "mundo do monitor" (TRUNCATE das
 * tabelas de expurgo + DELETE de jobs/warnings/instâncias/linhas de
 * estado semeados); cada teste semeia o que precisa. Nenhum `db:reset`.
 * O evento `contact.erased` da T9 NÃO pode ser apagado (app.audit_log não
 * tem policy de DELETE nem para o dono) — ele é "limpo" cobrindo-o com a
 * intenção de expurgo (o que o domínio entende por resolvido), e o reset
 * de cada teste recobre eventos dangling de execuções anteriores (o
 * truncate de intenções do setup remove a cobertura; sem a recobertura,
 * M7 ficaria em breach em todas as execuções seguintes do arquivo).
 *
 * Limiares D-1 (iguais aos do CLI em produção): 30 / 15 / 90 / 60.
 */

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, '..', '..', '..');
const tsx = join(repoRoot, 'node_modules', '.bin', 'tsx');

const webDb = createDatabase(urls.app, 'test-monitor-web');
const monitorDb = createDatabase(urls.monitor, 'test-monitor');
const monitorDbT1b = createDatabase(urls.monitor, 'test-monitor-t1b');
const migrator = new pg.Pool({ connectionString: urls.migrator });

const BASE_OPTS = {
  maxPendingAgeMinutes: 30,
  maxNoSuccessMinutes: 15,
  maxHeartbeatAgeSeconds: 90,
  skewWindowMinutes: 60,
  maxErasureRequestAgeMinutes: 30,
} as const;

/**
 * SLOP-04b R-1 — teste de tipos do `onCheckpoint`: callback síncrono que
 * lança é aceito; callback `async` é rejeitado pelo TypeScript (retorno
 * `undefined`). Se o `async` passar a ser aceito, o `@ts-expect-error`
 * abaixo vira erro de compilação e o typecheck falha.
 */
type OnCheckpoint = NonNullable<Parameters<typeof runMonitorCheck>[1]['onCheckpoint']>;
const syncThrowingCheckpoint: OnCheckpoint = (point) => {
  if (point === 'after-lock') throw new Error('callback explodiu');
};
// @ts-expect-error callback async não é aceito: onCheckpoint retorna undefined
const asyncCheckpoint: OnCheckpoint = async () => {};
void syncThrowingCheckpoint;
void asyncCheckpoint;

const CLI_ARGS = [
  '--max-pending-age-minutes',
  '30',
  '--max-no-success-minutes',
  '15',
  '--max-heartbeat-age-seconds',
  '90',
  '--skew-window-minutes',
  '60',
  '--max-erasure-request-age-minutes',
  '30',
] as const;

const SWEEP_QUEUE = 'retorna-file-purge-sweep';

/** Stub efêmero do heartbeat (UptimeRobot) dentro do teste; conta os hits. */
interface HeartbeatStub {
  url: string;
  hits: () => number;
  close: () => Promise<void>;
}

async function startStub(opts: { status?: number; delayMs?: number } = {}): Promise<HeartbeatStub> {
  let count = 0;
  const server: Server = http.createServer((_req, res) => {
    count++;
    res.on('error', () => undefined);
    const respond = () => {
      try {
        if (!res.writableEnded && !res.socket?.destroyed) {
          res.writeHead(opts.status ?? 200, { 'content-type': 'text/plain' });
          res.end('OK');
        }
      } catch {
        // Socket destruído pelo kill do processo — nada a fazer.
      }
    };
    if (opts.delayMs) setTimeout(respond, opts.delayMs);
    else respond();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`,
    hits: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function spawnCli(
  envOverride: Record<string, string | undefined> = {},
  script: string = 'scripts/monitor-check.ts',
): {
  child: ChildProcess;
  done: Promise<CliResult>;
} {
  const env: Record<string, string> = { ...process.env, APP_ENV: 'test' } as Record<string, string>;
  for (const [k, v] of Object.entries(envOverride)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const child = spawn(tsx, [script, ...(script === 'scripts/monitor-check.ts' ? CLI_ARGS : [])], {
    cwd: join(repoRoot, 'packages/core'),
    env,
    // Grupo próprio: o tsx executa o script num processo-filho node; matar
    // só o tsx órfã o filho (T4b). Com detached, o kill do grupo mata os dois.
    detached: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d: unknown) => {
    stdout += String(d);
  });
  child.stderr?.on('data', (d: unknown) => {
    stderr += String(d);
  });
  const done = new Promise<CliResult>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

async function runCli(
  envOverride: Record<string, string | undefined> = {},
  script?: string,
): Promise<CliResult> {
  return spawnCli(envOverride, script).done;
}

const CRASH_FIXTURE = 'test/fixtures/monitor-check-crash.ts';

/** Mata o grupo inteiro do CLI (tsx + o node-filho que roda o script). */
function killProcessGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Grupo já encerrado (o processo terminou antes do kill).
  }
}

/**
 * O fixture de crash mata o processo com SIGKILL, mas o tsx executa o script
 * num processo-filho node: o filho morre por sinal e o tsx sai com 137
 * (128+9). Aceita as duas superfícies do mesmo fato.
 */
function expectKilled(r: CliResult): void {
  const bySignal = r.code === null && r.signal === 'SIGKILL';
  const byTsxExit = r.code === 137 && r.signal === null;
  expect(bySignal || byTsxExit).toBe(true);
}

/** Linhas JSON `monitor_check_*` do stdout (logs + linha de desfecho). */
function monitorLines(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof obj['event'] === 'string' && (obj['event'] as string).startsWith('monitor_check_'))
        out.push(obj);
    } catch {
      // Linha JSON parcial — ignora.
    }
  }
  return out;
}

/** A única linha de desfecho (completed/breach/failed/skipped_overlap). */
function outcomeLine(stdout: string): Record<string, unknown> {
  const lines = monitorLines(stdout).filter((o) =>
    [
      'monitor_check_completed',
      'monitor_check_breach',
      'monitor_check_failed',
      'monitor_check_skipped_overlap',
    ].includes(o['event'] as string),
  );
  if (lines.length !== 1)
    throw new Error(
      `esperava exatamente 1 linha de desfecho, encontrei ${lines.length} em: ${stdout.slice(0, 500)}`,
    );
  return lines[0]!;
}

interface MonitorRunRow {
  runId: string;
  checkedAt: Date;
  verdict: string;
  alertDue: boolean;
  heartbeatPinged: boolean | null;
  checks: unknown;
}

async function listMonitorRuns(): Promise<MonitorRunRow[]> {
  const c = await migrator.connect();
  try {
    const { rows } = await c.query(
      `select run_id as "runId", checked_at as "checkedAt", verdict,
              alert_due as "alertDue", heartbeat_pinged as "heartbeatPinged", checks
         from ops.monitor_check_runs order by checked_at desc`,
    );
    return rows as MonitorRunRow[];
  } finally {
    c.release();
  }
}

/**
 * Restaura o mundo do monitor: sem pendências, sem jobs de sweep, sem
 * warnings, sem instância de worker, sem linhas de estado. O TRUNCATE (e
 * não DELETE) das tabelas de expurgo segue o setup-purge-isolation: o
 * migrator é dono e o TRUNCATE não é afetado por RLS. Ao fim, recobre os
 * eventos `contact.erased` dangling (ver coverDanglingErasedEvents) — o
 * truncate remove as coberturas anteriores, então a recobertura tem de
 * acontecer AQUI, depois do truncate, em todo teste (não basta um
 * beforeAll: o primeiro beforeEach desfaria a cobertura).
 */
async function resetMonitorWorld(): Promise<void> {
  const c = await migrator.connect();
  try {
    await c.query(`truncate table app.file_purge_intents, ops.pending_purge_orgs`);
    await c.query(`delete from pgboss.job where name in ('${SWEEP_QUEUE}', 'retorna-import')`);
    await c.query(`delete from pgboss.warning`);
    await c.query(`delete from pgboss.instance where application_name = 'retorna-worker'`);
    await c.query(`delete from ops.monitor_check_runs`);
  } finally {
    c.release();
  }
  await coverDanglingErasedEvents();
}

/**
 * Recobre eventos `contact.erased` sem intenção (M7) de execuções
 * anteriores — o truncate de intenções do setup remove a cobertura e o
 * evento não pode ser apagado. Enumera as orgs como monitor (policy D-4
 * USING(true)) e cobre cada evento com um job qualquer da org (o
 * migrador lê jobs com o GUC da org). Orgs sem job não podem ser cobertas
 * (a intenção exige import_job_id) — nesse caso só avisa; na prática não
 * ocorre (o evento nasce de um fluxo com job).
 */
async function coverDanglingErasedEvents(): Promise<void> {
  const orgs = await monitorDb.execute<{ id: string }>(
    sql`select id from app.organizations order by id`,
  );
  for (const org of orgs.rows) {
    const c = await migrator.connect();
    try {
      await c.query(`select set_config('app.organization_id', $1, false)`, [org.id]);
      await c.query(
        `insert into app.file_purge_intents
           (organization_id, import_job_id, erased_contact_id, request_ref, source,
            staging_rows_matched, files_present)
         select a.organization_id, j.id, a.entity_id::uuid,
                'req-cover-' || a.entity_id, 'erasure', 0, 0
           from app.audit_log a
           join lateral (
             select id from app.import_jobs
              where organization_id = a.organization_id
              order by created_at desc limit 1
           ) j on true
          where a.action = 'contact.erased' and a.entity_type = 'contact'
            and a.organization_id = $1
            and not exists (
              select 1 from app.file_purge_intents i
               where i.erased_contact_id = a.entity_id::uuid and i.source = 'erasure'
            )`,
        [org.id],
      );
    } finally {
      await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      c.release();
    }
  }
}

/** Mundo "tudo ok": sucesso recente do sweep + heartbeat recente do worker. */
async function seedAllOkWorld(): Promise<void> {
  const c = await migrator.connect();
  try {
    await c.query(
      `insert into pgboss.job (name, data, state, created_on, started_on, completed_on)
       values ('${SWEEP_QUEUE}', '{}'::jsonb, 'completed', now(), now(), now())`,
    );
    await c.query(
      `insert into pgboss.instance
         (id, host, pid, version, node_version, application_name, heartbeat_seconds,
          supervise, schedule, migrate, persist_queue_stats, persist_warnings,
          workers, config, started_on, heartbeat_on)
       values (gen_random_uuid(), 'test-host', 1234, '12.41.0', 'v22.0.0',
               'retorna-worker', 30, false, false, false, true, true,
               '[]'::jsonb, '{}'::jsonb, now(), now())`,
    );
  } finally {
    c.release();
  }
}

/** Linha de estado semeada como migrador (veredito anterior, p/ T8/T7). */
async function seedMonitorRun(opts: {
  verdict: 'ok' | 'breach' | 'error';
  alertDue: boolean;
  minutesAgo: number;
  heartbeatPinged?: boolean | null;
}): Promise<string> {
  const c = await migrator.connect();
  try {
    const { rows } = await c.query<{ run_id: string }>(
      `insert into ops.monitor_check_runs
         (checked_at, verdict, checks, heartbeat_pinged, alert_due)
       values (now() - make_interval(mins => $1), $2, '{}'::jsonb, $3, $4)
       returning run_id`,
      [opts.minutesAgo, opts.verdict, opts.heartbeatPinged ?? null, opts.alertDue],
    );
    return rows[0]!.run_id;
  } finally {
    c.release();
  }
}

let seq = 0;

async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `monitor-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Monitor ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
}

/** Leitura/escrita como migrador COM GUC de org (tabelas de `app` têm FORCE RLS). */
async function withOrg<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await migrator.connect();
  try {
    await c.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await c.query(`select set_config('app.user_id', $1, false)`, [randomUUID()]);
    return await fn(c);
  } finally {
    await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    await c.query(`select set_config('app.user_id', '', false)`).catch(() => null);
    c.release();
  }
}

/** Job mínimo (só o registro — a intenção precisa da FK). */
async function seedJobMinimal(ctx: { organizationId: string; userId: string }): Promise<string> {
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
  return jobId;
}

/** Intenção `pending` inserida direto (sem W1/G1), como no sweep. */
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

async function backdateIntent(intentId: string, orgId: string, minutesAgo: number): Promise<void> {
  await withOrg(orgId, async (c) => {
    await c.query(
      `update app.file_purge_intents set created_at = now() - make_interval(mins => $1) where id = $2`,
      [minutesAgo, intentId],
    );
  });
}

async function refreshRegistry(ctx: { organizationId: string }): Promise<void> {
  await withTenant(webDb, ctx.organizationId, async (tx) => {
    await tx.execute(sql`select app.refresh_pending_purge_org()`);
  });
}

/** Breach de M1 pelo caminho real: intenção pending antiga + registro. */
async function seedPendingBreach(
  ctx: { organizationId: string; userId: string },
  ageMinutes: number,
): Promise<void> {
  const jobId = await seedJobMinimal(ctx);
  const intentId = await insertIntent(ctx, jobId, randomUUID());
  await backdateIntent(intentId, ctx.organizationId, ageMinutes);
  await refreshRegistry(ctx);
}

async function insertContact(orgId: string): Promise<string> {
  return withOrg(orgId, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, 'Pessoa Monitor', 'lead') returning id`,
      [orgId],
    );
    return rows[0]!.id;
  });
}

/**
 * Evento `contact.erased` inserido direto como migrador. A policy
 * `audit_log_insert` para `contact.erased` exige CURRENT_USER =
 * 'retorna_migrator' + actor_type='user' + actor_id = current_user_id()
 * (GUCs de org e usuário setados).
 */
async function insertErasedAudit(
  ctx: { organizationId: string; userId: string },
  contactId: string,
  requestRef: string,
): Promise<void> {
  const c = await migrator.connect();
  try {
    await c.query(`select set_config('app.organization_id', $1, false)`, [ctx.organizationId]);
    await c.query(`select set_config('app.user_id', $1, false)`, [ctx.userId]);
    await c.query(
      `insert into app.audit_log
         (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
       values ($1, 'user', $2, 'contact.erased', 'contact', $3, $4::jsonb)`,
      [ctx.organizationId, ctx.userId, contactId, JSON.stringify({ requestRef })],
    );
  } finally {
    await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    await c.query(`select set_config('app.user_id', '', false)`).catch(() => null);
    c.release();
  }
}

beforeEach(async () => {
  await resetMonitorWorld();
});

afterAll(async () => {
  await Promise.allSettled([
    webDb.$client.end(),
    monitorDb.$client.end(),
    monitorDbT1b.$client.end(),
    migrator.end(),
  ]);
});

describe('G-21/G-22 — T1 snapshot consistente', () => {
  it('T1a (SQL): REPEATABLE READ com o lock primeiro não vê o INSERT+COMMIT concorrente; controle READ COMMITTED vê', async () => {
    const c1 = await migrator.connect();
    const c3 = await migrator.connect();
    let writerJobId: string | undefined;
    try {
      await c1.query('begin isolation level repeatable read');
      const lock = await c1.query<{ locked: boolean }>(
        `select pg_try_advisory_xact_lock(2026, 1208) as locked`,
      );
      expect(lock.rows[0]!.locked).toBe(true);
      const readMax = async (c: pg.PoolClient) => {
        const { rows } = await c.query<{ m: string | null }>(
          `select max(completed_on) as m from pgboss.job
            where name = '${SWEEP_QUEUE}' and state = 'completed'`,
        );
        return rows[0]!.m;
      };
      expect(await readMax(c1)).toBeNull();
      // Controle READ COMMITTED: lê o mesmo estado inicial.
      await c3.query('begin');
      expect(await readMax(c3)).toBeNull();
      // Escritor concorrente: INSERT + COMMIT no meio.
      const w = await migrator.connect();
      try {
        const { rows } = await w.query<{ id: string }>(
          `insert into pgboss.job (name, data, state, created_on, started_on, completed_on)
           values ('${SWEEP_QUEUE}', '{}'::jsonb, 'completed', now(), now(), now())
           returning id`,
        );
        writerJobId = rows[0]!.id;
      } finally {
        w.release();
      }
      // REPEATABLE READ segue vendo o estado pré-mudança (S3).
      expect(await readMax(c1)).toBeNull();
      // READ COMMITTED vê a mudança (S4).
      const after = await readMax(c3);
      expect(after).not.toBeNull();
      await c1.query('commit');
      await c3.query('commit');
    } finally {
      await c1.query('rollback').catch(() => null);
      await c3.query('rollback').catch(() => null);
      c1.release();
      c3.release();
      if (writerJobId) {
        const c = await migrator.connect();
        try {
          await c.query(`delete from pgboss.job where id = $1`, [writerJobId]);
        } finally {
          c.release();
        }
      }
    }
  });

  it('T1b (executor): M1–M7 da mesma execução são consistentes com um único instante', async () => {
    await seedAllOkWorld();
    const holder = await migrator.connect();
    // O poll lê pg_stat_activity COMO o papel monitor: um papel só vê
    // state/wait_event_type das próprias sessões — como migrador, a
    // sessão do monitor aparece com state/wait_event_type NULL e o poll
    // nunca a veria bloqueada.
    const pollClient = new pg.Client({ connectionString: urls.monitor });
    await pollClient.connect();
    let holderReleased = false;
    let runP: Promise<MonitorCheckOutcome> | undefined;
    try {
      await holder.query('begin');
      await holder.query(`lock table pgboss.job in access exclusive mode`);
      // O executor bloqueia em M2 (primeira leitura de pgboss.job).
      runP = runMonitorCheck(monitorDbT1b, BASE_OPTS);
      const started = Date.now();
      for (;;) {
        const { rows } = await pollClient.query<{ n: string }>(
          `select count(*)::text as n from pg_stat_activity
            where application_name = 'test-monitor-t1b' and wait_event_type = 'Lock'`,
        );
        if (Number(rows[0]!.n) >= 1) break;
        if (Date.now() - started > 10_000)
          throw new Error('a sessão do monitor não bloqueou em pgboss.job');
        await new Promise((r) => setTimeout(r, 100));
      }
      // Escritor concorrente: warning clock_skew com COMMIT no meio da execução.
      const w = await migrator.connect();
      let warningId: string;
      try {
        const { rows } = await w.query<{ id: string }>(
          `insert into pgboss.warning (type, message, data)
           values ('clock_skew', 't1 concorrente', '{}'::jsonb) returning id`,
        );
        warningId = rows[0]!.id;
      } finally {
        w.release();
      }
      const check = await migrator.connect();
      try {
        const { rows } = await check.query<{ n: string }>(
          `select count(*)::text as n from pgboss.warning where id = $1`,
          [warningId],
        );
        expect(Number(rows[0]!.n)).toBe(1); // o escritor commitou de fato
      } finally {
        check.release();
      }
      await holder.query('rollback');
      holderReleased = true;
      const outcome = await runP;
      // O executor NÃO viu o warning (snapshot do início da transação).
      expect(outcome.verdict).toBe('ok');
      expect(outcome.checks!.m6).toMatchObject({ status: 'ok', warningCount: 0 });
      expect(outcome.checks!.m4.scheduleExists).toBe(true);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]!.checks).toEqual(outcome.checks);
      expect((runs[0]!.checks as { m6: { warningCount: number } }).m6.warningCount).toBe(0);
    } finally {
      if (!holderReleased) await holder.query('rollback').catch(() => null);
      holder.release();
      await pollClient.end().catch(() => null);
      // Nunca vazar a transação do executor aberta para o próximo teste:
      // com o lock liberado ele termina sozinho; aguarda o desfecho.
      if (runP) await runP.catch(() => undefined);
    }
  }, 60_000);
});

describe('G-21/G-22 — T2 lock concorrente', () => {
  it('T2: segunda execução recebe false, faz ROLLBACK, loga skipped_overlap, exit 0, sem M1–M7/ping/linha', async () => {
    const stub = await startStub({ status: 200 });
    const holder = await migrator.connect();
    try {
      await holder.query('begin');
      const lock = await holder.query<{ locked: boolean }>(
        `select pg_try_advisory_xact_lock(2026, 1208) as locked`,
      );
      expect(lock.rows[0]!.locked).toBe(true);
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(0);
      expect(r.signal).toBeNull();
      const line = outcomeLine(r.stdout);
      expect(line).toMatchObject({
        event: 'monitor_check_skipped_overlap',
        verdict: 'ok',
        checks: null,
        heartbeatPinged: null,
        alertDue: false,
        runId: null,
      });
      // Só a linha de skip: nenhuma outra linha monitor_check_*.
      expect(
        monitorLines(r.stdout).filter((o) => o['event'] !== 'monitor_check_skipped_overlap'),
      ).toHaveLength(0);
      expect(stub.hits()).toBe(0);
      expect(await listMonitorRuns()).toHaveLength(0);
      await holder.query('rollback');
      // Sem contenção, a próxima execução completa normalmente.
      await seedAllOkWorld();
      const r2 = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r2.code).toBe(0);
      expect(outcomeLine(r2.stdout)).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
      });
      expect(stub.hits()).toBe(1);
      expect(await listMonitorRuns()).toHaveLength(1);
    } finally {
      await holder.query('rollback').catch(() => null);
      holder.release();
      await stub.close();
    }
  });
});

describe('G-21/G-22 — T3/T4 crash', () => {
  it('T3: crash antes do COMMIT (after-lock) — nenhuma linha, sem ping; próxima execução se recupera', async () => {
    await seedAllOkWorld();
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli(
        {
          UPTIMEROBOT_HEARTBEAT_URL: stub.url,
          MONITOR_TEST_CRASH_CHECKPOINT: 'after-lock',
        },
        CRASH_FIXTURE,
      );
      expectKilled(r);
      expect(await listMonitorRuns()).toHaveLength(0);
      expect(stub.hits()).toBe(0);
      const r2 = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r2.code).toBe(0);
      expect(outcomeLine(r2.stdout)).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
      });
      expect(stub.hits()).toBe(1);
      expect(await listMonitorRuns()).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it('T4: crash após o COMMIT (after-commit) — linha existe com veredito+alert_due; próxima execução não duplica o alerta', async () => {
    const { ctx } = await makeOrg();
    await seedPendingBreach(ctx, 90);
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli(
        {
          UPTIMEROBOT_HEARTBEAT_URL: stub.url,
          MONITOR_TEST_CRASH_CHECKPOINT: 'after-commit',
        },
        CRASH_FIXTURE,
      );
      expectKilled(r);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        verdict: 'breach',
        alertDue: true,
        heartbeatPinged: null,
      });
      expect(stub.hits()).toBe(0); // breach: ping retido por desenho (D-2)
      const r2 = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r2.code).toBe(0);
      expect(outcomeLine(r2.stdout)).toMatchObject({
        event: 'monitor_check_breach',
        verdict: 'breach',
        alertDue: false,
      });
      const runs2 = await listMonitorRuns();
      expect(runs2).toHaveLength(2);
      expect(runs2[0]).toMatchObject({ verdict: 'breach', alertDue: false });
      expect(stub.hits()).toBe(0);
    } finally {
      await stub.close();
    }
  });

  it('T4b: crash após o ping e antes do UPDATE — linha existe com heartbeat_pinged=NULL, mas o stub recebeu o ping', async () => {
    await seedAllOkWorld();
    // O stub atrasa a resposta em 5 s: o processo é morto depois que o
    // stub registra o hit e antes que o fetch resolva (o UPDATE só ocorre
    // após o fetch) — janela determinística de ~5 s.
    const stub = await startStub({ status: 200, delayMs: 5000 });
    const { child, done } = spawnCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
    try {
      const started = Date.now();
      while (stub.hits() === 0) {
        if (Date.now() - started > 10_000) throw new Error('o stub não recebeu o ping');
        await new Promise((r) => setTimeout(r, 50));
      }
      // Mata o GRUPO (tsx + node-filho): matar só o tsx órfã o filho, que
      // completaria o UPDATE e invalidaria o teste.
      killProcessGroup(child);
      const r = await done;
      expect(r.code).toBeNull();
      expect(r.signal).toBe('SIGKILL');
      expect(stub.hits()).toBe(1);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ verdict: 'ok', heartbeatPinged: null });
    } finally {
      killProcessGroup(child);
      await stub.close();
    }
  }, 60_000);
});

describe('G-21/G-22 — onCheckpoint que lança (SLOP-04b)', () => {
  it('exceção síncrona em after-lock não vira error, não faz rollback e a recuperação segue correta', async () => {
    await seedAllOkWorld();
    const stub = await startStub({ status: 200 });
    try {
      const outcome = await runMonitorCheck(monitorDb, {
        ...BASE_OPTS,
        heartbeatUrl: stub.url,
        onCheckpoint: (point) => {
          if (point === 'after-lock') throw new Error('callback explodiu');
        },
      });
      // Fluxo normal continua: sem error, sem rollback indevido da
      // transação (a linha é persistida) e com ping.
      expect(outcome).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
        heartbeatPinged: true,
        alertDue: false,
        exitCode: 0,
      });
      expect(stub.hits()).toBe(1);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ verdict: 'ok', alertDue: false, heartbeatPinged: true });

      // Recuperação: a execução seguinte, sem callback, conclui normal e
      // persiste a segunda linha sem duplicar alerta.
      const next = await runMonitorCheck(monitorDb, {
        ...BASE_OPTS,
        heartbeatUrl: stub.url,
      });
      expect(next).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
        heartbeatPinged: true,
        alertDue: false,
        exitCode: 0,
      });
      expect(stub.hits()).toBe(2);
      const runsAfter = await listMonitorRuns();
      expect(runsAfter).toHaveLength(2);
      expect(runsAfter[1]).toMatchObject({ verdict: 'ok', alertDue: false, heartbeatPinged: true });
    } finally {
      await stub.close();
    }
  });

  it('exceção síncrona em after-commit não altera veredito, exit code nem linha persistida', async () => {
    await seedAllOkWorld();
    const stub = await startStub({ status: 200 });
    try {
      const outcome = await runMonitorCheck(monitorDb, {
        ...BASE_OPTS,
        heartbeatUrl: stub.url,
        onCheckpoint: (point) => {
          if (point === 'after-commit') throw new Error('callback explodiu');
        },
      });
      expect(outcome).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
        heartbeatPinged: true,
        alertDue: false,
        exitCode: 0,
      });
      expect(stub.hits()).toBe(1);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ verdict: 'ok', alertDue: false, heartbeatPinged: true });
    } finally {
      await stub.close();
    }
  });
});

describe('G-21/G-22 — T5/T6 ping', () => {
  it('T5: ping bem-sucedido — stub atingido exatamente 1×; linha heartbeat_pinged=true', async () => {
    await seedAllOkWorld();
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(0);
      expect(outcomeLine(r.stdout)).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
        heartbeatPinged: true,
      });
      expect(stub.hits()).toBe(1);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ verdict: 'ok', heartbeatPinged: true });
    } finally {
      await stub.close();
    }
  });

  it('T6: ping malsucedido (stub 500) — 3 tentativas; linha heartbeat_pinged=false; veredito e exit inalterados', async () => {
    await seedAllOkWorld();
    const stub = await startStub({ status: 500 });
    try {
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(0);
      expect(outcomeLine(r.stdout)).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
        heartbeatPinged: false,
      });
      expect(stub.hits()).toBe(3);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ verdict: 'ok', heartbeatPinged: false });
    } finally {
      await stub.close();
    }
  }, 60_000);
});

describe('G-21/G-22 — T7 registro fiel do ping', () => {
  it('T7a: UPDATE atinge só o run_id corrente (linhas anteriores intactas)', async () => {
    await seedMonitorRun({
      verdict: 'ok',
      alertDue: false,
      minutesAgo: 120,
      heartbeatPinged: false,
    });
    await seedAllOkWorld();
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(0);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(2);
      const [latest, older] = runs as [MonitorRunRow, MonitorRunRow];
      expect(latest).toMatchObject({ verdict: 'ok', heartbeatPinged: true });
      expect(older).toMatchObject({ verdict: 'ok', alertDue: false, heartbeatPinged: false });
      expect(runs.filter((x) => x.heartbeatPinged === true)).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it('T7b: falha do UPDATE — log monitor_check_ping_record_failed, exit inalterado, linha fica NULL', async () => {
    await seedAllOkWorld();
    const stub = await startStub({ status: 200 });
    const c = await migrator.connect();
    try {
      // Simula o banco indisponível para o UPDATE revogando o grant
      // (determinístico; o caminho de erro é o mesmo — 42501 no UPDATE).
      await c.query(`revoke update on ops.monitor_check_runs from retorna_monitor`);
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(0); // exit inalterado: o veredito já estava determinado
      // A linha de desfecho relata o ping (bem-sucedido); o registro ficou NULL.
      expect(outcomeLine(r.stdout)).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
        heartbeatPinged: true,
      });
      expect(r.stdout).toContain('monitor_check_ping_record_failed');
      expect(stub.hits()).toBe(1); // o ping foi tentado; só o registro falhou
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ verdict: 'ok', heartbeatPinged: null });
    } finally {
      await c.query(`grant update (heartbeat_pinged) on ops.monitor_check_runs to retorna_monitor`);
      const { rows } = await c.query<{ ok: boolean }>(
        `select has_column_privilege('retorna_monitor', 'ops.monitor_check_runs', 'heartbeat_pinged', 'UPDATE') as ok`,
      );
      expect(rows[0]!.ok).toBe(true);
      c.release();
      await stub.close();
    }
  });
});

describe('G-21/G-22 — T8 transições, persistência e recuperação', () => {
  it('T8a: breach novo → exit 2 + alert_due=true; ping retido (heartbeat_pinged=NULL)', async () => {
    const { ctx } = await makeOrg();
    await seedPendingBreach(ctx, 90);
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(2);
      expect(outcomeLine(r.stdout)).toMatchObject({
        event: 'monitor_check_breach',
        verdict: 'breach',
        alertDue: true,
      });
      expect(stub.hits()).toBe(0);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        verdict: 'breach',
        alertDue: true,
        heartbeatPinged: null,
      });
    } finally {
      await stub.close();
    }
  });

  it('T8b: breach persistente (último alerta há 55 min) → exit 0 + alert_due=false', async () => {
    await seedMonitorRun({ verdict: 'breach', alertDue: true, minutesAgo: 55 });
    const { ctx } = await makeOrg();
    await seedPendingBreach(ctx, 90);
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(0);
      expect(outcomeLine(r.stdout)).toMatchObject({
        event: 'monitor_check_breach',
        verdict: 'breach',
        alertDue: false,
      });
      expect(stub.hits()).toBe(0);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(2);
      expect(runs[0]).toMatchObject({ verdict: 'breach', alertDue: false });
    } finally {
      await stub.close();
    }
  });

  it('T8c: lembrete de 60 min (último alerta há 65 min) → exit 2 + alert_due=true', async () => {
    await seedMonitorRun({ verdict: 'breach', alertDue: true, minutesAgo: 65 });
    const { ctx } = await makeOrg();
    await seedPendingBreach(ctx, 90);
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(2);
      expect(outcomeLine(r.stdout)).toMatchObject({
        event: 'monitor_check_breach',
        verdict: 'breach',
        alertDue: true,
      });
      expect(stub.hits()).toBe(0);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(2);
      expect(runs[0]).toMatchObject({ verdict: 'breach', alertDue: true });
    } finally {
      await stub.close();
    }
  });

  it('T8d: recuperação (breach → ok) → exit 0 + veredito ok + alert_due=false; ping retomado', async () => {
    await seedMonitorRun({ verdict: 'breach', alertDue: true, minutesAgo: 5 });
    await seedAllOkWorld();
    const stub = await startStub({ status: 200 });
    try {
      const r = await runCli({ UPTIMEROBOT_HEARTBEAT_URL: stub.url });
      expect(r.code).toBe(0);
      expect(outcomeLine(r.stdout)).toMatchObject({
        event: 'monitor_check_completed',
        verdict: 'ok',
        alertDue: false,
        heartbeatPinged: true,
      });
      expect(stub.hits()).toBe(1);
      const runs = await listMonitorRuns();
      expect(runs).toHaveLength(2);
      expect(runs[0]).toMatchObject({
        verdict: 'ok',
        alertDue: false,
        heartbeatPinged: true,
      });
    } finally {
      await stub.close();
    }
  });
});

describe('G-21/G-22 — T9/T10 e M4', () => {
  it('T10: 40001 (unitário, DB mockado) → exit 1, sem ping, sem linha de estado', async () => {
    const stub = await startStub({ status: 200 });
    try {
      const fakeDb = {
        transaction: async (): Promise<never> => {
          const e = new Error('could not serialize access due to concurrent update') as Error & {
            code: string;
          };
          e.code = '40001';
          throw e;
        },
        execute: async (): Promise<never> => {
          throw new Error('não usado neste teste');
        },
      } as unknown as Database;
      const outcome = await runMonitorCheck(fakeDb, {
        ...BASE_OPTS,
        heartbeatUrl: stub.url,
      });
      expect(outcome).toMatchObject({
        event: 'monitor_check_failed',
        verdict: 'error',
        checks: null,
        heartbeatPinged: null,
        alertDue: false,
        runId: null,
        exitCode: 1,
      });
      expect(stub.hits()).toBe(0);
      expect(await listMonitorRuns()).toHaveLength(0);
    } finally {
      await stub.close();
    }
  });

  it('M4 não-mascaramento: job completed de OUTRA fila não conta como sucesso do sweep', async () => {
    // 'outra-fila' literal exigiria criar a fila em pgboss.queue (a FK
    // q_fkey de pgboss.job exige fila existente); usa-se a fila real
    // `retorna-import` — outra fila que não a do sweep — com o mesmo
    // efeito para a asserção (M4 filtra pelo nome da fila do sweep).
    const c = await migrator.connect();
    try {
      await c.query(
        `insert into pgboss.job (name, data, state, created_on, started_on, completed_on)
         values ('retorna-import', '{}'::jsonb, 'completed', now(), now(), now())`,
      );
    } finally {
      c.release();
    }
    const outcome = await runMonitorCheck(monitorDb, BASE_OPTS);
    expect(outcome.checks!.m4).toMatchObject({ status: 'breach', lastSuccessAt: null });
  });

  it('T9: withTenant/savepoints — M7 por org, sem vazamento; executor COMO retorna_monitor (FLAG 1)', async () => {
    await seedAllOkWorld();
    const a = await makeOrg();
    const b = await makeOrg();
    const jobA = await seedJobMinimal(a.ctx);
    await seedJobMinimal(b.ctx);
    const contactA = await insertContact(a.ctx.organizationId);
    await insertContact(b.ctx.organizationId);
    // Org A tem o hit (erased sem intenção); org B não tem evento algum.
    await insertErasedAudit(a.ctx, contactA, `req-t9-${randomUUID()}`);
    const first = await runMonitorCheck(monitorDb, BASE_OPTS);
    expect(first.checks!.m7).toMatchObject({ status: 'breach', count: 1 });
    expect(first.verdict).toBe('breach');
    expect(first.exitCode).toBe(2);
    // Isolamento por org: o hit é só da org A (o GUC troca corretamente
    // entre savepoints — é este teste que prova o grant FLAG 1 end-to-end,
    // pois as policies de audit_log/file_purge_intents chamam
    // app.current_organization_id()).
    const erasedA = await findErasedContactsWithoutIntent(monitorDb, a.ctx.organizationId);
    expect(erasedA.map((x) => x.contactId)).toEqual([contactA]);
    expect(await findErasedContactsWithoutIntent(monitorDb, b.ctx.organizationId)).toEqual([]);
    // Controle: cobrindo o evento com a intenção, M7 zera (a org sem hit
    // nunca contribuiu). A cobertura é também a limpeza do evento, que não
    // pode ser apagado (sem policy de DELETE em app.audit_log).
    await insertIntent(a.ctx, jobA, contactA);
    const second = await runMonitorCheck(monitorDb, BASE_OPTS);
    expect(second.checks!.m7).toMatchObject({ status: 'ok', count: 0 });
    expect(second.verdict).toBe('ok');
    expect(second.exitCode).toBe(0);
  });
});
