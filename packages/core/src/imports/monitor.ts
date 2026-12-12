/**
 * Executor de monitoramento G-21/G-22 (CactivIA) — orquestração + veredito.
 *
 * Desenho normativo: fechamento consolidado de precisão G-21/G-22 (§1.1/§3)
 * + deliberação D-1–D-5. O script `packages/core/scripts/monitor-check.ts`
 * é só um CLI fino: parse de args, env, conexão e exit code.
 *
 * Uma execução = uma única transação em REPEATABLE READ:
 *   1. `SELECT pg_try_advisory_xact_lock(2026, 1208)` como PRIMEIRA
 *      instrução. Se `false`: ROLLBACK + log estruturado
 *      `monitor_check_skipped_overlap` + exit 0 — sem M1–M8, sem ping,
 *      sem linha de estado. Nunca a forma bloqueante do lock.
 *   2. M1–M8 no mesmo snapshot; M7 por org via `withTenant` (vira
 *      savepoint; o GUC sobrevive ao `RELEASE` — fechamento S1/S2).
 *   3. Leitura do veredito anterior + última linha com `alert_due = true`
 *      (lembrete de 60 min), cálculo do veredito + decisão de alerta,
 *      INSERT da linha (`heartbeat_pinged = NULL`) com `RETURNING run_id`.
 *   4. COMMIT no sucesso; ROLLBACK em qualquer erro (incl. 40001 → exit 1,
 *      sem ping, sem linha).
 *
 * Após o COMMIT (nunca dentro da transação): ping do heartbeat SOMENTE
 * quando o veredito é `ok` — em `breach` o ping é retido DELIBERADAMENTE
 * (D-2, opção (b): padrão até o canal (a) do Render ser verificado em
 * staging; a ausência do ping é o fallback que dispara o e-mail "down"
 * do UptimeRobot, e o ping retomado na recuperação sinaliza o "up" —
 * fechamento §1.3). `heartbeat_pinged` é atualizado por UPDATE posterior
 * (fechamento §1.2A): NULL = resultado não registrado; true = ping
 * confirmado; false = tentativas esgotadas.
 *
 * `alert_due` é DECISÃO, não comprovação de emissão nem de entrega
 * (fechamento §1.3): não há exactly-once; o sinal é at-least-once
 * (a próxima execução reavalia e o exit não-zero é o sinal).
 * INVARIANTE: a mesma variável `alertDue` determina o `alert_due` da
 * linha e o exit code — uma execução com `alert_due = true` nunca sai
 * com exit 0. Exit: `error` → 1; `breach` com `alertDue` → 2; senão 0.
 *
 * Hook de teste `MONITOR_CRASH_POINT` (`after-lock` | `after-commit`):
 * honrado SOMENTE com `APP_ENV === 'test'`; em qualquer outro ambiente
 * é ignorado com warning no log. SÓ para testes (T3/T4) — nunca em
 * staging/produção.
 */
import { sql, TransactionRollbackError } from 'drizzle-orm';
import { type Database, type Tx } from '@retorna/db';
import { findErasedContactsWithoutIntent } from './purge';
import {
  getLastSweepSuccess,
  getOldestStuckSweepJob,
  getRecentClockSkewWarnings,
  getSweepQueueStats,
  getSweepWorkerHeartbeat,
  listFailedSweepJobs,
  listPendingPurgeOrgs,
} from './file-purge-sweep';

/** Chave do advisory lock do monitor (fechamento §1.1). */
const MONITOR_ADVISORY_LOCK = [2026, 1208] as const;
/** Timeout global do executor, lado do cliente (fechamento §1.1). */
const GLOBAL_TIMEOUT_MS = 60_000;
/** Intervalo do lembrete de breach persistente (D-3). */
const ALERT_REMINDER_MS = 60 * 60_000;
/** Retenção da trilha de auditoria, em dias (D-3). */
const RETENTION_DAYS = 90;
/** Tentativas do ping de heartbeat + backoff entre elas (fechamento §1.2A). */
const PING_MAX_ATTEMPTS = 3;
const PING_BACKOFF_MS = [1_000, 2_000];
/** Timeout por tentativa de ping. */
const PING_ATTEMPT_TIMEOUT_MS = 10_000;

export type MonitorVerdict = 'ok' | 'breach' | 'error';
export type MonitorCheckStatus = 'ok' | 'breach';

export interface MonitorChecks {
  m1: { status: MonitorCheckStatus; oldestAgeMs: number | null; pendingCount: number };
  m2: {
    status: MonitorCheckStatus;
    byState: Record<string, number>;
    oldestStuckAgeMs: number | null;
  };
  m3: { status: MonitorCheckStatus; failedCount: number };
  m4: { status: MonitorCheckStatus; lastSuccessAt: string | null; scheduleExists: boolean };
  m5: {
    status: MonitorCheckStatus;
    lastHeartbeatAt: string | null;
    instanceCount: number;
    heartbeatSeconds: number | null;
  };
  m6: { status: MonitorCheckStatus; lastSkewAt: string | null; warningCount: number };
  m7: { status: MonitorCheckStatus; count: number };
  /** M8 (2.7c-5, D-7): idade da solicitação de exclusão assíncrona ativa mais antiga. */
  m8: { status: MonitorCheckStatus; oldestAgeMs: number | null; pendingCount: number };
}

export type MonitorEvent =
  | 'monitor_check_completed'
  | 'monitor_check_breach'
  | 'monitor_check_failed'
  | 'monitor_check_skipped_overlap';

export interface MonitorCheckOutcome {
  event: MonitorEvent;
  checkedAt: string;
  durationMs: number;
  verdict: MonitorVerdict;
  /** null quando a execução não completou os checks (skip ou erro). */
  checks: MonitorChecks | null;
  heartbeatPinged: boolean | null;
  alertDue: boolean;
  runId: string | null;
  exitCode: number;
}

export interface RunMonitorCheckOptions {
  /** M1: idade máxima da `pending` mais antiga (minutos). */
  maxPendingAgeMinutes: number;
  /**
   * M2 e M4: idade máxima sem sucesso/travamento (minutos). M2 e M4 são
   * ambos "> 1 intervalo" em D-1, por isso usam o MESMO valor.
   */
  maxNoSuccessMinutes: number;
  /** M5: idade máxima do heartbeat do worker (segundos). */
  maxHeartbeatAgeSeconds: number;
  /** M6: janela de warnings `clock_skew` (minutos). */
  skewWindowMinutes: number;
  /**
   * M8 (2.7c-5, D-7): idade máxima da solicitação de exclusão assíncrona
   * `pending`/`processing` mais antiga (minutos) — 2× o intervalo do
   * executor (30 min com schedule de 15 min), mesmo raciocínio de M1.
   */
  maxErasureRequestAgeMinutes: number;
  /** Roda as consultas e faz ROLLBACK explícito: sem INSERT, sem ping. */
  dryRun?: boolean;
  /** URL do heartbeat (UptimeRobot); sem ela, não há ping. */
  heartbeatUrl?: string;
  /** APP_ENV do processo (o hook de teste só é honrado com 'test'). */
  appEnv: string;
  /** Hook de teste MONITOR_CRASH_POINT (`after-lock` | `after-commit`). */
  crashPoint?: string;
}

function logJson(event: string, fields: Record<string, unknown>): void {
  console.info(JSON.stringify({ event, ...fields }));
}

/** Extrai o SQLSTATE do erro (mesmo padrão de `pgCode` em policy/erasure.ts). */
function pgCode(e: unknown): string | undefined {
  let code = (e as { code?: string }).code;
  let cause = (e as { cause?: unknown }).cause;
  while (!code && cause && typeof cause === 'object') {
    code = (cause as { code?: string }).code;
    cause = (cause as { cause?: unknown }).cause;
  }
  return code;
}

/**
 * Resumo do erro para stderr: mensagem + SQLSTATE + mensagem da causa
 * raiz do driver (é ela que diz por que a consulta falhou — ex. 42501).
 * Só nomes, motivos e códigos; nunca valores/segredos.
 */
function errorSummary(e: unknown): string {
  const base = e instanceof Error ? e.message : 'erro desconhecido';
  let root: unknown = e;
  while (root instanceof Error && (root as { cause?: unknown }).cause instanceof Error) {
    root = (root as { cause: Error }).cause;
  }
  const code = pgCode(e);
  const rootMessage = root instanceof Error && root !== e ? root.message : undefined;
  const suffix = [code ? `code=${code}` : undefined, rootMessage].filter(Boolean).join(' ');
  return suffix ? `${base} (${suffix})` : base;
}

class MonitorTimeoutError extends Error {
  constructor() {
    super(`tempo limite global de ${GLOBAL_TIMEOUT_MS} ms excedido`);
    this.name = 'MonitorTimeoutError';
  }
}

/**
 * Race com o timeout global do executor (fechamento §1.1): ao estourar,
 * erro → ROLLBACK → exit 1, sem ping. O race limita a espera do lado do
 * cliente; o ROLLBACK da transação em curso é forçado pelos timeouts da
 * conexão (`statement_timeout` 10s por statement + `query_timeout` 60s).
 */
function withGlobalTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MonitorTimeoutError()), GLOBAL_TIMEOUT_MS);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Hook de teste MONITOR_CRASH_POINT — SÓ para testes (T3/T4). Honrado
 * somente com APP_ENV === 'test'; em qualquer outro ambiente é ignorado
 * com warning no log. `after-lock` mata o processo dentro da transação
 * (ROLLBACK); `after-commit` mata logo após o COMMIT, antes do ping.
 */
function crashPointHook(
  options: RunMonitorCheckOptions,
  point: 'after-lock' | 'after-commit',
): void {
  const requested = options.crashPoint;
  if (!requested) return;
  if (options.appEnv !== 'test') {
    logJson('monitor_crash_point_ignored', {
      requested,
      appEnv: options.appEnv,
      reason: 'hook de teste; honrado somente com APP_ENV=test',
    });
    return;
  }
  if (requested !== 'after-lock' && requested !== 'after-commit') {
    logJson('monitor_crash_point_ignored', { requested, reason: 'valor desconhecido' });
    return;
  }
  if (requested === point) process.kill(process.pid, 'SIGKILL');
}

/**
 * M1–M8 dentro da transação externa (mesmo snapshot). Qualquer consulta
 * que falhe aborta a execução inteira (fail-closed — veredito `error`,
 * nunca `ok` com consulta cega; sem veredito `degraded`).
 */
async function runChecks(
  tx: Tx,
  options: RunMonitorCheckOptions,
  now: Date,
): Promise<MonitorChecks> {
  // M1 — idade da `pending` mais antiga (global, sem GUC).
  const pendingOrgs = await listPendingPurgeOrgs(tx);
  let oldestPendingAt: Date | null = null;
  let pendingCount = 0;
  for (const row of pendingOrgs) {
    pendingCount += row.pendingJobs;
    const at = new Date(row.oldestPendingAt);
    if (oldestPendingAt === null || at < oldestPendingAt) oldestPendingAt = at;
  }
  const m1AgeMs = oldestPendingAt === null ? null : now.getTime() - oldestPendingAt.getTime();
  const m1: MonitorChecks['m1'] = {
    status: m1AgeMs !== null && m1AgeMs > options.maxPendingAgeMinutes * 60_000 ? 'breach' : 'ok',
    oldestAgeMs: m1AgeMs,
    pendingCount,
  };

  // M2 — profundidade da fila + idade do job travado mais antigo.
  const queueStats = await getSweepQueueStats(tx);
  const byState: Record<string, number> = {};
  for (const row of queueStats) byState[row.state] = row.count;
  const oldestStuck = await getOldestStuckSweepJob(tx);
  const oldestStuckAgeMs =
    oldestStuck === null ? null : now.getTime() - new Date(oldestStuck).getTime();
  const m2: MonitorChecks['m2'] = {
    status:
      oldestStuckAgeMs !== null && oldestStuckAgeMs > options.maxNoSuccessMinutes * 60_000
        ? 'breach'
        : 'ok',
    byState,
    oldestStuckAgeMs,
  };

  // M3 — qualquer job de sweep em `failed`.
  const failedJobs = await listFailedSweepJobs(tx);
  const m3: MonitorChecks['m3'] = {
    status: failedJobs.length > 0 ? 'breach' : 'ok',
    failedCount: failedJobs.length,
  };

  // M4 — ausência de sucesso (mesmo limiar de M2: "> 1 intervalo", D-1)
  // ou schedule inexistente.
  const lastSuccess = await getLastSweepSuccess(tx);
  const m4AgeMs =
    lastSuccess.lastCompletedOn === null
      ? null
      : now.getTime() - new Date(lastSuccess.lastCompletedOn).getTime();
  const m4: MonitorChecks['m4'] = {
    status:
      !lastSuccess.scheduleExists ||
      m4AgeMs === null ||
      m4AgeMs > options.maxNoSuccessMinutes * 60_000
        ? 'breach'
        : 'ok',
    lastSuccessAt:
      lastSuccess.lastCompletedOn === null
        ? null
        : new Date(lastSuccess.lastCompletedOn).toISOString(),
    scheduleExists: lastSuccess.scheduleExists,
  };

  // M5 — heartbeat do worker; o `heartbeatSeconds` lido da linha vai para
  // o JSON como diagnóstico (o limiar vem do argumento, D-1).
  const heartbeat = await getSweepWorkerHeartbeat(tx);
  const heartbeatAgeMs =
    heartbeat.lastHeartbeat === null
      ? null
      : now.getTime() - new Date(heartbeat.lastHeartbeat).getTime();
  const m5: MonitorChecks['m5'] = {
    status:
      heartbeat.instanceCount === 0 ||
      heartbeatAgeMs === null ||
      heartbeatAgeMs > options.maxHeartbeatAgeSeconds * 1000
        ? 'breach'
        : 'ok',
    lastHeartbeatAt:
      heartbeat.lastHeartbeat === null ? null : new Date(heartbeat.lastHeartbeat).toISOString(),
    instanceCount: heartbeat.instanceCount,
    heartbeatSeconds: heartbeat.heartbeatSeconds,
  };

  // M6 — qualquer warning `clock_skew` na janela.
  const skewWarnings = await getRecentClockSkewWarnings(tx, options.skewWindowMinutes);
  const m6: MonitorChecks['m6'] = {
    status: skewWarnings.length > 0 ? 'breach' : 'ok',
    lastSkewAt:
      skewWarnings.length === 0 ? null : new Date(skewWarnings[0]!.createdOn).toISOString(),
    warningCount: skewWarnings.length,
  };

  // M7 — erased sem intenção, por org (policy D-4: só a coluna `id` de
  // `app.organizations`; NUNCA lista por configuração nem o registro
  // `ops.pending_purge_orgs` como lista). Agrega só a contagem; ids de
  // contato NUNCA vão para o log.
  const { rows: orgRows } = await tx.execute<{ id: string }>(
    sql`select id from app.organizations order by id`,
  );
  let m7Count = 0;
  for (const org of orgRows) {
    const erased = await findErasedContactsWithoutIntent(tx, org.id);
    m7Count += erased.length;
  }
  const m7: MonitorChecks['m7'] = { status: m7Count > 0 ? 'breach' : 'ok', count: m7Count };

  // M8 — solicitação de exclusão assíncrona ativa envelhecida (2.7c-5,
  // D-7): sem evento e sem intenção durante a janela, M1–M8 não a veem.
  // Leitura global pelas colunas (status, created_at) com a policy dedicada
  // do monitor (migration 0025, padrão da exceção D-4 da 0024); severidade
  // alta — entra no veredito como os demais checks.
  const m8Rows = await tx.execute<{ oldest: string | null; n: number }>(sql`
    select min(created_at) as oldest, count(*)::int as n
      from app.erasure_requests
     where status in ('pending', 'processing')`);
  const m8Oldest = m8Rows.rows[0]?.oldest ?? null;
  const m8AgeMs = m8Oldest === null ? null : now.getTime() - new Date(m8Oldest).getTime();
  const m8: MonitorChecks['m8'] = {
    status:
      m8AgeMs !== null && m8AgeMs > options.maxErasureRequestAgeMinutes * 60_000 ? 'breach' : 'ok',
    oldestAgeMs: m8AgeMs,
    pendingCount: m8Rows.rows[0]?.n ?? 0,
  };

  return { m1, m2, m3, m4, m5, m6, m7, m8 };
}

interface PreviousState {
  prevVerdict: MonitorVerdict | null;
  lastAlertAt: Date | null;
}

/** Veredito anterior + última linha com `alert_due = true` (lembrete). */
async function readPreviousState(tx: Tx): Promise<PreviousState> {
  const prev = await tx.execute<{ verdict: string; checkedAt: string }>(sql`
    select verdict, checked_at as "checkedAt" from ops.monitor_check_runs
     order by checked_at desc limit 1`);
  const lastAlert = await tx.execute<{ checkedAt: string }>(sql`
    select checked_at as "checkedAt" from ops.monitor_check_runs
     where alert_due = true order by checked_at desc limit 1`);
  const prevVerdict = prev.rows[0]?.verdict;
  return {
    prevVerdict:
      prevVerdict === 'ok' || prevVerdict === 'breach' || prevVerdict === 'error'
        ? prevVerdict
        : null,
    lastAlertAt: lastAlert.rows[0] === undefined ? null : new Date(lastAlert.rows[0].checkedAt),
  };
}

function decideVerdict(
  checks: MonitorChecks,
  prev: PreviousState,
  now: Date,
): { verdict: 'ok' | 'breach'; alertDue: boolean } {
  const verdict =
    checks.m1.status === 'breach' ||
    checks.m2.status === 'breach' ||
    checks.m3.status === 'breach' ||
    checks.m4.status === 'breach' ||
    checks.m5.status === 'breach' ||
    checks.m6.status === 'breach' ||
    checks.m7.status === 'breach' ||
    checks.m8.status === 'breach'
      ? 'breach'
      : 'ok';
  // Transição ok→breach (ou primeira execução, ou após erro) OU lembrete
  // de 60 min de breach persistente. Sem linha anterior com `alert_due`,
  // trata como transição (o histórico pode ter sido purgado — D-3).
  const alertDue =
    verdict === 'breach' &&
    (prev.prevVerdict !== 'breach' ||
      prev.lastAlertAt === null ||
      now.getTime() - prev.lastAlertAt.getTime() >= ALERT_REMINDER_MS);
  return { verdict, alertDue };
}

/**
 * Ping do heartbeat (UptimeRobot) com até 3 tentativas e backoff 1s/2s.
 * Sucesso = resposta 2xx. Nunca registra a URL nem a mensagem do erro no
 * log (a URL do heartbeat é segredo): só tentativa, status e nome do erro.
 */
async function pingHeartbeat(url: string, runId: string): Promise<boolean> {
  for (let attempt = 1; attempt <= PING_MAX_ATTEMPTS; attempt++) {
    logJson('monitor_check_ping_attempted', { runId, attempt });
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(PING_ATTEMPT_TIMEOUT_MS) });
      if (res.ok) {
        logJson('monitor_check_ping_succeeded', { runId, attempt, status: res.status });
        return true;
      }
      logJson('monitor_check_ping_failed', { runId, attempt, status: res.status });
    } catch (e) {
      logJson('monitor_check_ping_failed', {
        runId,
        attempt,
        error: e instanceof Error ? e.name : 'unknown',
      });
    }
    if (attempt < PING_MAX_ATTEMPTS) await sleep(PING_BACKOFF_MS[attempt - 1]!);
  }
  return false;
}

/** Purga de retenção D-3 (90 dias), best-effort: falha só gera log. */
async function purgeRetention(db: Database): Promise<void> {
  try {
    await db.execute(sql`
      delete from ops.monitor_check_runs
       where checked_at < now() - make_interval(days => ${RETENTION_DAYS})`);
  } catch (e) {
    logJson('monitor_check_retention_purge_failed', { code: pgCode(e) });
  }
}

type TxOutcome =
  | { kind: 'skipped' }
  | { kind: 'dry-run'; verdict: 'ok' | 'breach'; checks: MonitorChecks; alertDue: boolean }
  | {
      kind: 'committed';
      verdict: 'ok' | 'breach';
      checks: MonitorChecks;
      alertDue: boolean;
      runId: string;
    };

/**
 * A transação única (REPEATABLE READ). `tx.rollback()` é controle de fluxo
 * (skip/dry-run): o Drizzle emite o ROLLBACK e relança
 * `TransactionRollbackError`, tratado abaixo — o desfecho já está em
 * `outcome`. Qualquer outro erro propaga e vira veredito `error`.
 */
async function runTransaction(
  db: Database,
  options: RunMonitorCheckOptions,
  checkedAt: Date,
): Promise<TxOutcome> {
  let outcome: TxOutcome | null = null;
  try {
    await db.transaction(
      async (tx) => {
        // PRIMEIRA instrução da transação: o lock. Nunca a forma bloqueante.
        const lock = await tx.execute<{ locked: boolean }>(
          sql`select pg_try_advisory_xact_lock(${MONITOR_ADVISORY_LOCK[0]}, ${MONITOR_ADVISORY_LOCK[1]}) as locked`,
        );
        if (lock.rows[0]?.locked !== true) {
          // Sem M1–M8, sem ping, sem linha de estado. O log estruturado
          // `monitor_check_skipped_overlap` é a linha de saída da
          // execução (emitida abaixo, uma única linha no stdout).
          outcome = { kind: 'skipped' };
          await tx.rollback();
        }
        crashPointHook(options, 'after-lock');
        const prev = await readPreviousState(tx);
        const checks = await runChecks(tx, options, checkedAt);
        const { verdict, alertDue } = decideVerdict(checks, prev, checkedAt);
        if (options.dryRun) {
          outcome = { kind: 'dry-run', verdict, checks, alertDue };
          await tx.rollback();
        }
        const inserted = await tx.execute<{ runId: string }>(sql`
          insert into ops.monitor_check_runs (checked_at, verdict, checks, heartbeat_pinged, alert_due)
          values (${checkedAt.toISOString()}::timestamptz, ${verdict}, ${JSON.stringify(checks)}::jsonb, null, ${alertDue})
          returning run_id as "runId"`);
        const runId = inserted.rows[0]?.runId;
        if (!runId) throw new Error('insert da linha de estado sem run_id');
        outcome = { kind: 'committed', verdict, checks, alertDue, runId };
      },
      { isolationLevel: 'repeatable read' },
    );
  } catch (e) {
    if (e instanceof TransactionRollbackError) {
      if (outcome !== null) return outcome;
      throw new Error('rollback sem desfecho registrado', { cause: e });
    }
    throw e;
  }
  if (outcome === null) throw new Error('transação terminou sem desfecho registrado');
  return outcome;
}

/** A linha JSON de saída (uma linha no stdout; sem o exit code). */
function printOutcomeLine(result: MonitorCheckOutcome): void {
  console.info(
    JSON.stringify({
      event: result.event,
      checkedAt: result.checkedAt,
      durationMs: result.durationMs,
      verdict: result.verdict,
      checks: result.checks,
      heartbeatPinged: result.heartbeatPinged,
      alertDue: result.alertDue,
      runId: result.runId,
    }),
  );
}

/**
 * Executa um check completo de monitoramento (M1–M8) e imprime UMA linha
 * JSON no stdout com o resultado. O CLI só define o exit code a partir
 * de `outcome.exitCode`. Erros vão para stderr como mensagem apenas
 * (nunca valores/segredos) e também geram a linha `monitor_check_failed`.
 */
export async function runMonitorCheck(
  db: Database,
  options: RunMonitorCheckOptions,
): Promise<MonitorCheckOutcome> {
  const startedAt = performance.now();
  const checkedAt = new Date();
  const durationMs = () => Math.round(performance.now() - startedAt);
  try {
    const outcome = await withGlobalTimeout(runTransaction(db, options, checkedAt));

    if (outcome.kind === 'skipped') {
      const result: MonitorCheckOutcome = {
        event: 'monitor_check_skipped_overlap',
        checkedAt: checkedAt.toISOString(),
        durationMs: durationMs(),
        verdict: 'ok',
        checks: null,
        heartbeatPinged: null,
        alertDue: false,
        runId: null,
        exitCode: 0,
      };
      printOutcomeLine(result);
      return result;
    }

    if (outcome.kind === 'dry-run') {
      const result: MonitorCheckOutcome = {
        event: outcome.verdict === 'breach' ? 'monitor_check_breach' : 'monitor_check_completed',
        checkedAt: checkedAt.toISOString(),
        durationMs: durationMs(),
        verdict: outcome.verdict,
        checks: outcome.checks,
        heartbeatPinged: null,
        alertDue: outcome.alertDue,
        runId: null,
        exitCode: outcome.alertDue ? 2 : 0,
      };
      printOutcomeLine(result);
      return result;
    }

    // COMMIT retornou: a linha existe. Hook de teste (T4) antes do ping.
    crashPointHook(options, 'after-commit');

    // Ping SOMENTE com veredito `ok`. Em `breach` o ping é retido
    // deliberadamente (D-2, opção (b) — ver o cabeçalho do módulo):
    // a ausência do ping dispara o alerta "down" do UptimeRobot, e o
    // ping retomado na recuperação sinaliza o "up" (fechamento §1.3).
    // Em `error` não há ping (a execução nem chega aqui).
    let heartbeatPinged: boolean | null = null;
    if (outcome.verdict === 'ok') {
      if (options.heartbeatUrl) {
        const pinged = await pingHeartbeat(options.heartbeatUrl, outcome.runId);
        heartbeatPinged = pinged;
        try {
          await db.execute(sql`
            update ops.monitor_check_runs set heartbeat_pinged = ${pinged}
             where run_id = ${outcome.runId}`);
        } catch (e) {
          // O veredito já está determinado: falha do UPDATE só gera log.
          logJson('monitor_check_ping_record_failed', { runId: outcome.runId, code: pgCode(e) });
        }
      } else {
        logJson('monitor_check_ping_skipped', {
          runId: outcome.runId,
          reason: 'heartbeat_url_not_configured',
        });
      }
    } else {
      logJson('monitor_check_ping_skipped', { runId: outcome.runId, reason: 'breach_no_ping' });
    }

    // Retenção D-3, best-effort, após o ping/UPDATE.
    await purgeRetention(db);

    const result: MonitorCheckOutcome = {
      event: outcome.verdict === 'breach' ? 'monitor_check_breach' : 'monitor_check_completed',
      checkedAt: checkedAt.toISOString(),
      durationMs: durationMs(),
      verdict: outcome.verdict,
      checks: outcome.checks,
      heartbeatPinged,
      alertDue: outcome.alertDue,
      runId: outcome.runId,
      exitCode: outcome.alertDue ? 2 : 0,
    };
    printOutcomeLine(result);
    return result;
  } catch (e) {
    // Fail-closed: qualquer falha (conexão, consulta, 40001, timeout
    // global) é veredito `error` — NUNCA `ok` com consulta cega.
    // Sem ping, sem linha de estado (a transação fez ROLLBACK).
    console.error(errorSummary(e));
    const result: MonitorCheckOutcome = {
      event: 'monitor_check_failed',
      checkedAt: checkedAt.toISOString(),
      durationMs: durationMs(),
      verdict: 'error',
      checks: null,
      heartbeatPinged: null,
      alertDue: false,
      runId: null,
      exitCode: 1,
    };
    printOutcomeLine(result);
    return result;
  }
}
