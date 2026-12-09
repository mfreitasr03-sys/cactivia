import { sql } from 'drizzle-orm';
import { QUEUES } from '@retorna/config';
import { withTenant, type Database, type DbOrTx } from '@retorna/db';
import { recordPendingPurgeAudits } from './purge';

// Uso aprovado de withTenant: contexto de SISTEMA do worker/CLI — não há
// usuário nem membership; a organização vem da descoberta (registro
// `ops.pending_purge_orgs`, via função controlada) ou de --org explícito no
// CLI, e F1 revalida a org do job sob RLS forçada antes de qualquer DELETE
// (ver WITH_TENANT_ALLOWED em eslint.config.mjs).

/**
 * Núcleo do varredor B1 e do manual X1 (Etapa 2.7c-3, especificação §5.5/§6).
 *
 * A tabela `app.file_purge_intents` é a única fonte da verdade; a mensagem
 * da fila carrega só o tick do relógio e não decide nada. Cada job roda em
 * transação própria (F1 + passo 2 de auditoria em transação separada):
 * recusa de F1 é desfecho, não erro; exceção/timeout conta como erro e
 * registra `attempts`/`last_error` (só o código), sem abortar o tique.
 *
 * M7 NÃO roda aqui: por padrão (D-B1-7 — recomendação da especificação
 * seguida, decisão ainda pendente), a detecção de `contact.erased` sem
 * intenção é só por consulta manual (`findErasedContactsWithoutIntent`).
 */

/**
 * Tetos do varredor (G-20, enquadramento inicial — não SLA; a fixar por
 * medição, M-2). Valores de §5.8 da especificação.
 */
export const FILE_PURGE_SWEEP_LIMITS = {
  /** Teto de jobs por tique (global, todas as orgs). */
  maxJobsPerTick: 100,
  /** Orçamento do tique (ms). Para no que ocorrer primeiro: teto ou orçamento. */
  totalBudgetMs: 300_000,
  /** statement_timeout de cada chamada a F1 (ms) — mesmo valor de S1. */
  perJobStatementTimeoutMs: 10_000,
} as const;

export interface FilePurgeSweepLimits {
  maxJobsPerTick?: number;
  totalBudgetMs?: number;
  perJobStatementTimeoutMs?: number;
}

export interface PendingPurgeOrg {
  organizationId: string;
  oldestPendingAt: string;
  pendingJobs: number;
}

export interface PendingPurgeCandidate {
  importJobId: string;
  oldestPendingAt: string;
  /** Partes presentes no momento da listagem (para --dry-run; pode mudar até F1). */
  filesPresent: number;
  /** Linhas de staging presentes no momento da listagem (para --dry-run). */
  stagingRowsMatched: number;
}

export interface PurgedJobCounts {
  importJobId: string;
  filesDeleted: number;
  rowsDeleted: number;
  intentsCompleted: number;
  intentsNotApplicable: number;
}

export interface SweepPendingPurgesResult {
  attempted: number;
  purged: number;
  skippedNonTerminal: number;
  skippedUnconfirmed: number;
  refusedNotFound: number;
  refusedWrongOrg: number;
  errors: number;
  ms: number;
  purgedJobs: PurgedJobCounts[];
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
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

function logJson(event: string, fields: Record<string, unknown>): void {
  console.info(JSON.stringify({ event, ...fields }));
}

/**
 * Descoberta de orgs com `pending` (§5.6): chama a função controlada
 * `app.list_pending_purge_orgs()` SEM contexto de tenant — a descoberta não
 * depende de GUC por desenho (T-B1-2-T1/T5). Retorna só agregados, na ordem
 * da `pending` mais antiga.
 */
export async function listPendingPurgeOrgs(db: DbOrTx): Promise<PendingPurgeOrg[]> {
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

/**
 * Candidatos `pending` de uma org, por job (a unidade de trabalho é o job:
 * uma chamada a F1 transiciona TODAS as intenções `pending` dele), ordenados
 * pela `pending` mais antiga. Com `jobId`, restringe a um único job.
 */
export async function listPendingPurgeIntents(
  db: Database,
  organizationId: string,
  options: { limit?: number; jobId?: string } = {},
): Promise<PendingPurgeCandidate[]> {
  const limit = options.limit ?? FILE_PURGE_SWEEP_LIMITS.maxJobsPerTick;
  return withTenant(db, organizationId, async (tx) => {
    const rows = rowsOf<PendingPurgeCandidate>(
      await tx.execute(
        options.jobId
          ? sql`
        select i.import_job_id as "importJobId",
               min(i.created_at) as "oldestPendingAt",
               (select count(*)::int from app.import_files f
                 where f.import_job_id = i.import_job_id) as "filesPresent",
               (select count(*)::int from app.import_rows r
                 where r.import_job_id = i.import_job_id) as "stagingRowsMatched"
          from app.file_purge_intents i
         where i.organization_id = ${organizationId}
           and i.status = 'pending'
           and i.import_job_id = ${options.jobId}
         group by i.import_job_id
         order by min(i.created_at), i.import_job_id
         limit ${limit}`
          : sql`
        select i.import_job_id as "importJobId",
               min(i.created_at) as "oldestPendingAt",
               (select count(*)::int from app.import_files f
                 where f.import_job_id = i.import_job_id) as "filesPresent",
               (select count(*)::int from app.import_rows r
                 where r.import_job_id = i.import_job_id) as "stagingRowsMatched"
          from app.file_purge_intents i
         where i.organization_id = ${organizationId}
           and i.status = 'pending'
         group by i.import_job_id
         order by min(i.created_at), i.import_job_id
         limit ${limit}`,
      ),
    );
    return rows;
  });
}

/**
 * Registra tentativa falha de F1 na intenção (§7.5 — recomendação da
 * especificação seguida, decisão D-B1-5 ainda pendente): só em
 * exceção/timeout da chamada; recusas (`refused_*`) NÃO incrementam —
 * a intenção não está falhando, está aguardando ou já foi resolvida por
 * outro executor. Sem teto de tentativas e sem desistência: a intenção
 * permanece `pending` e visível até resolução humana. Retorna o novo
 * `attempts` da intenção, ou `null` quando a escrita falhou (o evento
 * `file_purge_job_failed` registra esse `null` — a falha de registro
 * fica visível no log, nunca silenciosa).
 */
async function recordPurgeAttempt(
  db: Database,
  organizationId: string,
  importJobId: string,
  code: string | undefined,
): Promise<number | null> {
  try {
    const rows = await withTenant(db, organizationId, async (tx) => {
      const result = await tx.execute(sql`
        update app.file_purge_intents
           set attempts = attempts + 1, last_error = ${code ?? 'unknown'},
               updated_at = now()
         where organization_id = ${organizationId}
           and import_job_id = ${importJobId}
           and status = 'pending'
         returning attempts`);
      return rowsOf<{ attempts: number }>(result);
    });
    return rows[0]?.attempts ?? null;
  } catch (e) {
    // O registro da tentativa nunca pode derrubar o tique.
    logJson('file_purge_attempt_record_failed', {
      organizationId,
      importJobId,
      code: pgCode(e),
    });
    return null;
  }
}

/**
 * Varre as intenções `pending` de UMA org (§5.5): por job, até o teto ou o
 * orçamento. Cada job roda em transação própria com `statement_timeout`;
 * a chamada a F1 em curso nunca é interrompida pelo orçamento — o orçamento
 * é verificado ANTES de cada job. Após cada `purged`, o passo 2 (evento)
 * roda imediatamente via reconciliador; ao fim, o reconciliador roda de
 * novo para fechar eventos de tiques interrompidos (T7). Falha do passo 2
 * nunca desfaz o expurgo. Retorna contagens (nomes canônicos §5.5).
 */
export async function sweepPendingPurges(
  db: Database,
  organizationId: string,
  options: {
    limit?: number;
    timeBudgetMs?: number;
    perJobStatementTimeoutMs?: number;
    jobId?: string;
    /** Executor que aparece nos logs por job (`sweep` no tique, `manual` no X1). */
    executor?: 'sweep' | 'manual';
  } = {},
): Promise<SweepPendingPurgesResult> {
  const startedAt = performance.now();
  const limit = options.limit ?? FILE_PURGE_SWEEP_LIMITS.maxJobsPerTick;
  const timeBudgetMs = options.timeBudgetMs ?? FILE_PURGE_SWEEP_LIMITS.totalBudgetMs;
  const perJobMs =
    options.perJobStatementTimeoutMs ?? FILE_PURGE_SWEEP_LIMITS.perJobStatementTimeoutMs;
  const executor = options.executor ?? 'sweep';
  const result: SweepPendingPurgesResult = {
    attempted: 0,
    purged: 0,
    skippedNonTerminal: 0,
    skippedUnconfirmed: 0,
    refusedNotFound: 0,
    refusedWrongOrg: 0,
    errors: 0,
    ms: 0,
    purgedJobs: [],
  };

  const candidates = await listPendingPurgeIntents(db, organizationId, {
    limit,
    jobId: options.jobId,
  });
  for (const candidate of candidates) {
    if (performance.now() - startedAt > timeBudgetMs) break;
    result.attempted += 1;
    let outcome: {
      outcome?: string;
      filesDeleted?: number;
      rowsDeleted?: number;
      intentsCompleted?: number;
      intentsNotApplicable?: number;
    } | null = null;
    try {
      outcome = await withTenant(db, organizationId, async (tx) => {
        await tx.execute(sql`select set_config('statement_timeout', ${String(perJobMs)}, true)`);
        const { rows } = await tx.execute<{ outcome: unknown }>(sql`
          select app.purge_import_job_files(${candidate.importJobId}::uuid) as outcome`);
        return rows[0]?.outcome as typeof outcome;
      });
    } catch (e) {
      result.errors += 1;
      const code = pgCode(e);
      // Registra a tentativa ANTES do log: o evento carrega o `attempts`
      // após esta falha (§9.3 [PROPOSTA] — BAIXO-2).
      const attempts = await recordPurgeAttempt(db, organizationId, candidate.importJobId, code);
      logJson('file_purge_job_failed', {
        organizationId,
        importJobId: candidate.importJobId,
        code,
        executor,
        attempts,
      });
      continue;
    }
    if (!outcome || typeof outcome.outcome !== 'string') {
      result.errors += 1;
      const attempts = await recordPurgeAttempt(
        db,
        organizationId,
        candidate.importJobId,
        'unknown_outcome',
      );
      logJson('file_purge_job_failed', {
        organizationId,
        importJobId: candidate.importJobId,
        code: 'unknown_outcome',
        executor,
        attempts,
      });
      continue;
    }
    switch (outcome.outcome) {
      case 'purged': {
        result.purged += 1;
        const purged = {
          importJobId: candidate.importJobId,
          filesDeleted: outcome.filesDeleted ?? 0,
          rowsDeleted: outcome.rowsDeleted ?? 0,
          intentsCompleted: outcome.intentsCompleted ?? 0,
          intentsNotApplicable: outcome.intentsNotApplicable ?? 0,
        };
        result.purgedJobs.push(purged);
        logJson('file_purge_job_purged', {
          ...purged,
          organizationId,
          executor,
        });
        // Passo 2 imediato (reconciliador); falha aqui não desfaz o expurgo.
        try {
          await recordPendingPurgeAudits(db, organizationId);
        } catch (e) {
          logJson('file_purge_sweep_audit_failed', {
            organizationId,
            importJobId: candidate.importJobId,
            code: pgCode(e),
          });
        }
        break;
      }
      case 'refused_non_terminal':
        result.skippedNonTerminal += 1;
        break;
      case 'refused_unconfirmed':
        result.skippedUnconfirmed += 1;
        break;
      case 'refused_job_not_found':
        result.refusedNotFound += 1;
        logJson('file_purge_job_refused_not_found', {
          organizationId,
          importJobId: candidate.importJobId,
        });
        break;
      case 'refused_wrong_organization':
        result.refusedWrongOrg += 1;
        logJson('file_purge_job_refused_wrong_org', {
          organizationId,
          importJobId: candidate.importJobId,
        });
        break;
      default: {
        result.errors += 1;
        // Desfecho desconhecido de F1: tentativa falha como nos demais
        // erros (§5.5 passo 2d) — o job não foi expurgado nem recusado, e
        // o `attempts`/`last_error` é o diagnóstico dessa divergência.
        // Precedente: o caso `!outcome` acima já registra a tentativa.
        const unknownAttempts = await recordPurgeAttempt(
          db,
          organizationId,
          candidate.importJobId,
          `unknown_outcome:${outcome.outcome}`,
        );
        logJson('file_purge_job_failed', {
          organizationId,
          importJobId: candidate.importJobId,
          code: `unknown_outcome:${outcome.outcome}`,
          executor,
          attempts: unknownAttempts,
        });
        break;
      }
    }
  }

  // Reconciliador ao fim do tique/org: fecha eventos de tiques
  // interrompidos entre o COMMIT de F1 e o passo 2 (T7).
  try {
    await recordPendingPurgeAudits(db, organizationId);
  } catch (e) {
    logJson('file_purge_sweep_audit_failed', {
      organizationId,
      code: pgCode(e),
    });
  }

  result.ms = Math.round(performance.now() - startedAt);
  return result;
}

// ---------------------------------------------------------------------------
// Reconciliação do registro (backfill de intenções preexistentes, §5.6.3-C (3))
// ---------------------------------------------------------------------------

export interface PendingPurgeRegistryReconciliation {
  organizationId: string;
  /** Linha atual do registro (null quando a org não está registrada). */
  registry: { oldestPendingAt: string | null; pendingJobs: number } | null;
  /** Agregado real recomputado a partir das intenções. */
  actual: { oldestPendingAt: string | null; pendingJobs: number };
  inSync: boolean;
  /** Desfecho da manutenção (quando executada). */
  outcome?: 'refreshed' | 'cleared';
}

/**
 * Reconciliação manual do registro de UMA org (operador, papel migrador,
 * com GUC por org). Sem `--dry-run`, executa a manutenção
 * (`app.refresh_pending_purge_org()` — o mesmo recompute de W1/G1/F1) e
 * devolve o antes/depois; com `--dry-run`, só compara, sem escrever.
 * A migration 0023 não faz backfill (roda sem GUC e `file_purge_intents`
 * tem FORCE RLS): intenções pendentes preexistentes só entram no registro
 * por esta reconciliação — nunca por bypass.
 */
export async function reconcilePendingPurgeRegistry(
  db: Database,
  organizationId: string,
  options: { dryRun?: boolean } = {},
): Promise<PendingPurgeRegistryReconciliation> {
  return withTenant(db, organizationId, async (tx) => {
    const readAggregate = async () => {
      const rows = rowsOf<{ oldestPendingAt: string | null; pendingJobs: number }>(
        await tx.execute(sql`
          select min(created_at) as "oldestPendingAt",
                 count(distinct import_job_id)::int as "pendingJobs"
            from app.file_purge_intents
           where status = 'pending' and organization_id = ${organizationId}`),
      );
      return rows[0] ?? { oldestPendingAt: null, pendingJobs: 0 };
    };
    const readRegistry = async () => {
      // O migrador é dono da tabela em `ops` (sem FORCE): lê direto, sem GUC.
      const rows = rowsOf<{ oldestPendingAt: string | null; pendingJobs: number }>(
        await tx.execute(sql`
          select oldest_pending_at as "oldestPendingAt", pending_jobs as "pendingJobs"
            from ops.pending_purge_orgs where organization_id = ${organizationId}`),
      );
      return rows[0] ?? null;
    };

    const before = await readRegistry();
    // timestamptz chega do pg como Date (ou string): comparar por instante,
    // nunca por referência — `===` entre dois Date seria sempre falso.
    const sameInstant = (a: string | Date | null | undefined, b: string | Date | null) =>
      (a == null && b == null) ||
      (a != null && b != null && new Date(a).getTime() === new Date(b).getTime());
    if (options.dryRun) {
      const actual = await readAggregate();
      return {
        organizationId,
        registry: before,
        actual,
        inSync:
          (before?.pendingJobs ?? 0) === actual.pendingJobs &&
          sameInstant(before?.oldestPendingAt, actual.oldestPendingAt),
      };
    }
    const { rows } = await tx.execute<{ outcome: { outcome: string } }>(sql`
      select app.refresh_pending_purge_org() as outcome`);
    const outcome = rows[0]?.outcome?.outcome as 'refreshed' | 'cleared';
    const actual = await readAggregate();
    const after = await readRegistry();
    return {
      organizationId,
      registry: after,
      actual,
      inSync:
        (after?.pendingJobs ?? 0) === actual.pendingJobs &&
        sameInstant(after?.oldestPendingAt, actual.oldestPendingAt),
      outcome,
    };
  });
}

// ---------------------------------------------------------------------------
// Monitoramento M2/M3/M5 (consultas, §10.4)
// ---------------------------------------------------------------------------

/** M2 — profundidade da fila de sweep, por estado (`pgboss.job`). */
export async function getSweepQueueStats(db: DbOrTx): Promise<{ state: string; count: number }[]> {
  const { rows } = await db.execute<{ state: string; count: number }>(sql`
    select state, count(*)::int as count from pgboss.job
     where name = ${QUEUES.sweep.name} group by state order by state`);
  return rows;
}

/** M3 — jobs de sweep em `failed` (visíveis; o próximo tique cria job novo). */
export async function listFailedSweepJobs(
  db: DbOrTx,
  options: { limit?: number } = {},
): Promise<{ id: string; createdOn: string; output: unknown }[]> {
  const { rows } = await db.execute<{
    id: string;
    createdOn: string;
    output: unknown;
  }>(sql`
    select id, created_on as "createdOn", output from pgboss.job
     where name = ${QUEUES.sweep.name} and state = 'failed'
     order by created_on desc limit ${options.limit ?? 10}`);
  return rows;
}

/**
 * M5 — heartbeat do worker (`pgboss.instance`): último batimento de uma
 * instância viva (`stopped_on IS NULL`) com o `application_name` dado.
 * Limiar de obsolescência a corrigir contra o comportamento real da 12.41.0
 * (fechamento D-6 Apêndice B, G21) — a consulta devolve o fato, não o juízo.
 *
 * `heartbeatSeconds` é o `heartbeat_seconds` lido da linha da instância de
 * batimento mais recente (Adendo de Precisão, ponto 1): é ele que define o
 * intervalo esperado entre batimentos (D-1: limiar de M5 = 3× esse valor,
 * passado como argumento ao executor, nunca fixado aqui).
 */
export async function getSweepWorkerHeartbeat(
  db: DbOrTx,
  applicationName = 'retorna-worker',
): Promise<{
  lastHeartbeat: string | null;
  instanceCount: number;
  heartbeatSeconds: number | null;
}> {
  const { rows } = await db.execute<{
    lastHeartbeat: string | null;
    instanceCount: number;
    heartbeatSeconds: number | null;
  }>(sql`
    select max(heartbeat_on) as "lastHeartbeat",
           count(*)::int as "instanceCount",
           (select heartbeat_seconds from pgboss.instance
             where application_name = ${applicationName} and stopped_on is null
             order by heartbeat_on desc nulls last limit 1) as "heartbeatSeconds"
      from pgboss.instance
     where application_name = ${applicationName} and stopped_on is null`);
  return rows[0] ?? { lastHeartbeat: null, instanceCount: 0, heartbeatSeconds: null };
}

/**
 * M4 — último tique bem-sucedido do varredor + existência do schedule
 * (G-21/G-22). O tique vazio também completa, então `max(completed_on)`
 * distingue "varredor parado" de "nada para fazer". O filtro é SEMPRE pelo
 * nome da fila (`retorna-file-purge-sweep`): nunca mascarado por jobs de
 * outras filas.
 */
export async function getLastSweepSuccess(
  db: DbOrTx,
): Promise<{ lastCompletedOn: string | null; scheduleExists: boolean }> {
  const { rows } = await db.execute<{
    lastCompletedOn: string | null;
    scheduleExists: boolean;
  }>(sql`
    select (select max(completed_on) from pgboss.job
             where name = ${QUEUES.sweep.name} and state = 'completed') as "lastCompletedOn",
           exists(select 1 from pgboss.schedule
                   where name = ${QUEUES.sweep.name}) as "scheduleExists"`);
  return rows[0] ?? { lastCompletedOn: null, scheduleExists: false };
}

/**
 * M6 — warnings `clock_skew` persistidos pelo timekeeper do pg-boss na
 * janela (minutos). Retorna todas as linhas da janela, da mais recente
 * para a mais antiga; a coluna `message` NÃO é lida (fora dos grants do
 * monitor).
 */
export async function getRecentClockSkewWarnings(
  db: DbOrTx,
  windowMinutes: number,
): Promise<{ type: string; createdOn: string; data: unknown }[]> {
  const { rows } = await db.execute<{ type: string; createdOn: string; data: unknown }>(sql`
    select type, created_on as "createdOn", data from pgboss.warning
     where type = 'clock_skew'
       and created_on > now() - make_interval(mins => ${windowMinutes})
     order by created_on desc`);
  return rows;
}

/**
 * M2 (complemento) — `created_on` mais antigo entre os jobs da fila do
 * sweep em estado `created`/`active` (ou null quando não há nenhum).
 * `getSweepQueueStats` devolve só contagens por estado — insuficiente para
 * o limiar D-1 ("job created/active sem completed por > 1 intervalo"):
 * o limiar precisa da idade do job travado mais antigo.
 */
export async function getOldestStuckSweepJob(db: DbOrTx): Promise<string | null> {
  const { rows } = await db.execute<{ oldestCreatedOn: string | null }>(sql`
    select min(created_on) as "oldestCreatedOn" from pgboss.job
     where name = ${QUEUES.sweep.name} and state in ('created', 'active')`);
  return rows[0]?.oldestCreatedOn ?? null;
}
