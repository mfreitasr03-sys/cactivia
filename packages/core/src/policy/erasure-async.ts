import { sql } from 'drizzle-orm';
import { withTenant, type Database, type DbOrTx, type Tx } from '@retorna/db';
import type { SuppressionKeyring } from '@retorna/config';
import { recordAudit } from '../audit';
import {
  discoverRawMatchesWith,
  identitiesOf,
  preReadPurgeJobs,
  readIdentity,
  tuplesOf,
  type ErasureCounts,
  type FilePurgeAggregate,
} from './erasure';
import { requireKeyring } from './suppression-hmac';

/**
 * Executor de exclusão assíncrona (Etapa 2.7c-5, D-1 opção (B): fases com
 * progresso durável). A tabela `app.erasure_requests` é a única fonte da
 * verdade; a mensagem da fila carrega só o tick (D-3). Cada fase roda numa
 * transação própria chamando a função controlada correspondente
 * (migration 0025, §2.6.1) — o worker nunca faz DELETE/UPDATE direto em
 * tabelas de negócio, e a solicitação (criada pelo papel app) é a
 * autorização (D-5 opção (c), sem assinatura).
 *
 * Ordem das fases: suppressions → staging → deals → records → closing →
 * finalize. Supressões primeiro: a partir daí nenhuma consolidação recria
 * o titular, mesmo que o executor morra no meio. A re-contagem de
 * fechamento usa a mesma definição da 0019; divergência volta a
 * suppressions no próximo tique, até o limite de voltas (D-9) →
 * `failed`/`closing_divergence`, sem retry automático. Erro transitório de
 * fase volta a `pending` com `attempts`+1 e `last_error` só com o código
 * (sem PII), sem teto de tentativas — a recuperação é o próximo tique e a
 * detecção de parada é o M8. Recusa de função controlada é desfecho: sem
 * retry e sem `attempts`.
 *
 * Contexto de sistema (withTenant): sem usuário nem membership; a
 * organização vem da descoberta (registro `ops.pending_erasure_orgs`) ou de
 * --org explícito no CLI, e cada função controlada revalida tenant,
 * solicitação e fase sob RLS forçada antes de qualquer efeito.
 */

export const ERASURE_ASYNC_PHASES = [
  'suppressions',
  'staging',
  'deals',
  'records',
  'closing',
  'finalize',
] as const;
export type ErasureAsyncPhase = (typeof ERASURE_ASYNC_PHASES)[number];

/**
 * Lotes e orçamentos (§2.3.6). Números fixados pelo benchmark T12
 * (scripts/bench-erasure-async.ts) com folga ≥ 2× — ver
 * docs/development/etapa-2-7c-5.md.
 */
export const ERASURE_ASYNC_LIMITS = {
  /** Linhas por lote de DELETE/UPDATE de fase. */
  batchSize: 5_000,
  /** statement_timeout de cada chamada de fase (ms). */
  perPhaseStatementTimeoutMs: 10_000,
  /** lock_timeout de cada transação de fase (ms). */
  perPhaseLockTimeoutMs: 5_000,
  /** Orçamento do tique (ms): para no que ocorrer primeiro. */
  totalBudgetMs: 300_000,
  /** Teto de solicitações por tique (global, todas as orgs). */
  maxRequestsPerTick: 100,
  /** Limite de voltas da re-contagem de fechamento (D-9). */
  maxClosingRounds: 3,
  /** Tetos da tentativa síncrona S1 pós-fechamento (mesmos de W1/S1). */
  s1TotalBudgetMs: 10_000,
  s1PerJobStatementTimeoutMs: 10_000,
  s1MaxJobsPerRequest: 10,
} as const;

export interface ErasureAsyncLimits {
  batchSize?: number;
  perPhaseStatementTimeoutMs?: number;
  perPhaseLockTimeoutMs?: number;
  totalBudgetMs?: number;
  maxRequestsPerTick?: number;
  maxClosingRounds?: number;
}

export type PendingErasureOrg = {
  organizationId: string;
  oldestPendingAt: string;
  pendingRequests: number;
};

export type ErasureRequestSummary = {
  id: string;
  contactId: string;
  status: string;
  phase: string;
  attempts: number;
  lastError: string | null;
  closingRounds: number;
  suppressionsEnsured: number;
  counts: ErasureCounts;
  deletedCounts: Record<string, number>;
  createdAt: string;
  completedAt: string | null;
};

export type ProcessErasureRequestOutcome =
  | 'completed'
  | 'failed'
  | 'refused'
  | 'error'
  | 'closing_divergence'
  | 'budget_exhausted'
  | 'paused';

export interface ProcessErasureRequestResult {
  requestId: string;
  organizationId: string;
  outcome: ProcessErasureRequestOutcome;
  /** Desfecho da função controlada quando outcome = 'refused'. */
  refusal?: string;
  /** Código do erro quando outcome = 'error' (sem PII). */
  errorCode?: string;
  phaseCalls: number;
  /** Agregado de expurgo de arquivos após o fechamento (das intenções). */
  filePurge?: FilePurgeAggregate;
}

export interface ErasureAsyncTickResult {
  orgsProcessed: number;
  requestsAttempted: number;
  completed: number;
  failed: number;
  refused: number;
  errors: number;
  closingDivergences: number;
  budgetExhausted: boolean;
  ms: number;
}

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

interface PhaseOutcome {
  outcome: string;
  phase?: string;
  nextPhase?: string;
  deleted?: number;
  remaining?: number;
  suppressionsEnsured?: number;
  counts?: ErasureCounts;
  closingRounds?: number;
  contactId?: string;
  intentsCreated?: number;
  purgeJobIds?: string[];
  status?: string;
  lastError?: string;
}

/**
 * Descoberta de orgs com solicitações ativas, sem GUC e sem PII (padrão
 * `listPendingPurgeOrgs`). Falha aqui derruba o tique (fail-closed: lista
 * incompleta seria drenagem parcial silenciosa).
 */
export async function listPendingErasureOrgs(db: DbOrTx): Promise<PendingErasureOrg[]> {
  const { rows } = await db.execute<PendingErasureOrg>(sql`
    select organization_id as "organizationId",
           oldest_pending_at as "oldestPendingAt",
           pending_requests as "pendingRequests"
      from app.list_pending_erasure_orgs()`);
  return rows;
}

/** Solicitações de uma org (ativas por padrão), mais antigas primeiro. */
export async function listErasureRequests(
  db: Database,
  organizationId: string,
  options: { limit?: number; includeTerminal?: boolean; requestId?: string } = {},
): Promise<ErasureRequestSummary[]> {
  return withTenant(db, organizationId, async (tx) => {
    const { rows } = await tx.execute<ErasureRequestSummary>(sql`
      select id, contact_id as "contactId", status, phase, attempts,
             last_error as "lastError", closing_rounds as "closingRounds",
             suppressions_ensured as "suppressionsEnsured", counts,
             deleted_counts as "deletedCounts", created_at as "createdAt",
             completed_at as "completedAt"
        from app.erasure_requests
       where organization_id = ${organizationId}
         ${options.includeTerminal ? sql`` : sql`and status in ('pending', 'processing')`}
         ${options.requestId ? sql`and id = ${options.requestId}` : sql``}
       order by created_at, id
       limit ${options.limit ?? ERASURE_ASYNC_LIMITS.maxRequestsPerTick}`);
    return rows;
  });
}

async function readRequest(
  db: Database,
  organizationId: string,
  requestId: string,
): Promise<{
  id: string;
  contactId: string;
  status: string;
  phase: ErasureAsyncPhase;
  identities: {
    emails?: string[];
    phones?: string[];
    externalRefs?: { dataSourceId: string; externalId: string }[];
  };
} | null> {
  return withTenant(db, organizationId, async (tx) => {
    const { rows } = await tx.execute<{
      id: string;
      contactId: string;
      status: string;
      phase: ErasureAsyncPhase;
      identities: {
        emails?: string[];
        phones?: string[];
        externalRefs?: { dataSourceId: string; externalId: string }[];
      };
    }>(sql`
      select id, contact_id as "contactId", status, phase, identities
        from app.erasure_requests
       where organization_id = ${organizationId} and id = ${requestId}`);
    return rows[0] ?? null;
  });
}

/**
 * Uma transação de fase: trava consultiva por solicitação (dois tiques
 * sobrepostos não executam a mesma fase em paralelo — o segundo desiste
 * como recusa), timeouts da fase e a chamada à função controlada.
 */
async function callPhaseFunction(
  db: Database,
  organizationId: string,
  requestId: string,
  limits: Required<ErasureAsyncLimits>,
  call: (tx: Tx) => Promise<PhaseOutcome>,
): Promise<PhaseOutcome> {
  return withTenant(db, organizationId, async (tx) => {
    await tx.execute(
      sql`select set_config('lock_timeout', ${String(limits.perPhaseLockTimeoutMs)}, true)`,
    );
    await tx.execute(
      sql`select set_config('statement_timeout', ${String(limits.perPhaseStatementTimeoutMs)}, true)`,
    );
    const lock = await tx.execute<{ locked: boolean }>(sql`
      select pg_try_advisory_xact_lock(hashtext(${'erasure-async:' + requestId})) as locked`);
    if (lock.rows[0]?.locked !== true) {
      return { outcome: 'refused_busy' };
    }
    return call(tx);
  });
}

async function phaseOutcomeOf(tx: Tx, query: ReturnType<typeof sql>): Promise<PhaseOutcome> {
  const { rows } = await tx.execute<{ outcome: PhaseOutcome }>(query);
  const outcome = rows[0]?.outcome;
  if (!outcome || typeof outcome.outcome !== 'string') {
    throw new Error('erasure-async: phase function returned no outcome');
  }
  return outcome;
}

/**
 * Fase suppressions: antes da função controlada, atualiza o snapshot de
 * identidades/tuplas com as identidades atuais do contato (o executor tem
 * o keyring; a função valida o conjunto contra o snapshot do banco).
 * Mesma transação: refresh + blocks ou nada.
 */
async function runSuppressionsPhase(
  db: Database,
  organizationId: string,
  requestId: string,
  contactId: string,
  keyring: SuppressionKeyring,
  limits: Required<ErasureAsyncLimits>,
): Promise<PhaseOutcome> {
  const snapshot = await withTenant(db, organizationId, (tx) => readIdentity(tx, contactId));
  return callPhaseFunction(db, organizationId, requestId, limits, async (tx) => {
    if (snapshot) {
      const ids = identitiesOf(snapshot);
      const tuples = tuplesOf(organizationId, keyring, ids);
      const refreshed = await phaseOutcomeOf(
        tx,
        sql`select app.async_erasure_refresh_identities(
              ${requestId}::uuid, ${keyring.currentVersion},
              ${JSON.stringify(tuples)}::jsonb) as outcome`,
      );
      if (refreshed.outcome !== 'identities_refreshed') return refreshed;
    }
    return phaseOutcomeOf(
      tx,
      sql`select app.async_erasure_suppressions(${requestId}::uuid) as outcome`,
    );
  });
}

/**
 * Re-scan de fechamento (§2.3.2 fase 5): re-executa a descoberta de jobs
 * (passo 1 em TS + pré-leitura SQL) com as identidades gravadas/atuais e
 * funde os jobs na solicitação antes da re-contagem.
 */
async function runClosingRescan(
  db: Database,
  organizationId: string,
  requestId: string,
  contactId: string,
  storedIdentities: {
    emails?: string[];
    phones?: string[];
    externalRefs?: { dataSourceId: string; externalId: string }[];
  },
  limits: Required<ErasureAsyncLimits>,
): Promise<PhaseOutcome> {
  const snapshot = await withTenant(db, organizationId, (tx) => readIdentity(tx, contactId));
  const current = snapshot ? identitiesOf(snapshot) : { emails: [], phones: [], externalRefs: [] };
  const emails = [...new Set([...(storedIdentities.emails ?? []), ...current.emails])];
  const phones = [...new Set([...(storedIdentities.phones ?? []), ...current.phones])];
  const refKey = (r: { dataSourceId: string; externalId: string }) =>
    `${r.dataSourceId}:${r.externalId}`;
  const refsByKey = new Map<string, { dataSourceId: string; externalId: string }>();
  for (const r of [...(storedIdentities.externalRefs ?? []), ...current.externalRefs]) {
    refsByKey.set(refKey(r), r);
  }
  const ids = { emails, phones, externalRefs: [...refsByKey.values()] };
  const rawMatches = await discoverRawMatchesWith((fn) => withTenant(db, organizationId, fn), ids);
  const jobs = await withTenant(db, organizationId, (tx) =>
    preReadPurgeJobs(
      tx,
      organizationId,
      contactId,
      ids,
      rawMatches.matchedRowIds,
      rawMatches.jobMaps,
    ),
  );
  return callPhaseFunction(db, organizationId, requestId, limits, (tx) =>
    phaseOutcomeOf(
      tx,
      sql`select app.async_erasure_merge_purge_jobs(
            ${requestId}::uuid, ${JSON.stringify(jobs)}::jsonb) as outcome`,
    ),
  );
}

/** Registra erro transitório: attempts+1, last_error só código, volta a pending. */
async function recordPhaseError(
  db: Database,
  organizationId: string,
  requestId: string,
  code: string,
): Promise<void> {
  try {
    await withTenant(db, organizationId, async (tx) => {
      await tx.execute(sql`
        update app.erasure_requests
           set attempts = attempts + 1, last_error = ${code},
               status = 'pending', updated_at = now()
         where organization_id = ${organizationId} and id = ${requestId}
           and status in ('pending', 'processing')`);
    });
  } catch (e) {
    // O registro da tentativa nunca pode derrubar o tique; a falha fica
    // visível no log (nunca silenciosa).
    logJson('erasure_async_attempt_record_failed', {
      organizationId,
      requestId,
      code: pgCode(e),
    });
  }
}

const PURGE_PRESERVED = [
  'import_jobs',
  'import_declarations',
  'permission_attestations',
  'audit_log',
  'canonicals',
  'idempotency_keys',
] as const;

/**
 * S1 pós-fechamento (§2.7.2): tenta expurgar os jobs terminais com intenção
 * `pending` desta exclusão, com o mesmo orçamento do S1 síncrono. Variante
 * do worker: F1 via withTenant e evento `import.erasure_purged` com ator
 * `system` (a variante da web grava ator `user`). Nunca lança: o
 * fechamento já foi commitado e o varredor B1 é a recuperação durável.
 */
async function attemptAsyncSynchronousFilePurge(
  db: Database,
  organizationId: string,
  erasedContactId: string,
): Promise<FilePurgeAggregate> {
  const startedAt = performance.now();
  try {
    const candidates = await withTenant(db, organizationId, async (tx) => {
      const { rows } = await tx.execute<{
        importJobId: string;
        status: string;
        completedAt: string | null;
      }>(sql`
        select i.import_job_id as "importJobId", j.status,
               j.completed_at as "completedAt"
          from app.file_purge_intents i
          join app.import_jobs j on j.id = i.import_job_id
         where i.organization_id = ${organizationId}
           and i.erased_contact_id = ${erasedContactId}
           and i.source = 'erasure' and i.status = 'pending'
         order by i.import_job_id
         limit ${ERASURE_ASYNC_LIMITS.s1MaxJobsPerRequest}`);
      return rows;
    });
    const terminal = candidates.filter(
      (c) => c.status === 'completed' || (c.status === 'failed' && c.completedAt !== null),
    );
    for (const job of terminal) {
      if (performance.now() - startedAt > ERASURE_ASYNC_LIMITS.s1TotalBudgetMs) break;
      let outcome: {
        outcome?: string;
        filesDeleted?: number;
        rowsDeleted?: number;
        intentsCompleted?: number;
        intentsNotApplicable?: number;
      } | null = null;
      try {
        outcome = await withTenant(db, organizationId, async (tx) => {
          await tx.execute(
            sql`select set_config('statement_timeout', ${String(ERASURE_ASYNC_LIMITS.s1PerJobStatementTimeoutMs)}, true)`,
          );
          const { rows } = await tx.execute<{ outcome: unknown }>(sql`
            select app.purge_import_job_files(${job.importJobId}::uuid) as outcome`);
          return rows[0]?.outcome as typeof outcome;
        });
      } catch (e) {
        logJson('erasure_async_synchronous_purge_failed', {
          organizationId,
          importJobId: job.importJobId,
          code: pgCode(e),
        });
        continue;
      }
      if (!outcome || outcome.outcome !== 'purged') continue;
      const filesDeleted = outcome.filesDeleted ?? 0;
      const rowsDeleted = outcome.rowsDeleted ?? 0;
      const intentsCompleted = outcome.intentsCompleted ?? 0;
      const nothingToPurge = filesDeleted === 0 && rowsDeleted === 0 && intentsCompleted === 0;
      try {
        await withTenant(db, organizationId, async (tx) => {
          await recordAudit(tx, {
            organizationId,
            actor: { type: 'system' },
            action: 'import.erasure_purged',
            entityType: 'import_job',
            entityId: job.importJobId,
            metadata: {
              filesDeleted,
              rowsDeleted,
              intentsCompleted,
              intentsNotApplicable: outcome.intentsNotApplicable ?? 0,
              purgedAt: new Date().toISOString(),
              preserved: [...PURGE_PRESERVED],
              justification: nothingToPurge
                ? 'job sem partes nem staging no momento da execução (not_applicable): nada a eliminar; registros preservados'
                : 'expurgo por exclusão (D12 §5): job terminal com intenção pending; bytes eliminados',
            },
          });
        });
      } catch (e) {
        logJson('erasure_async_erasure_purged_event_failed', {
          organizationId,
          importJobId: job.importJobId,
          code: pgCode(e),
        });
      }
    }
  } catch (e) {
    logJson('erasure_async_synchronous_purge_failed', {
      organizationId,
      erasedContactId,
      code: pgCode(e),
    });
  }
  // Agregado das intenções persistidas (mesma regra de W1 §4.6).
  const intents = await withTenant(db, organizationId, async (tx) => {
    const { rows } = await tx.execute<{ status: string; inconclusive: boolean }>(sql`
      select status, inconclusive from app.file_purge_intents
       where organization_id = ${organizationId}
         and erased_contact_id = ${erasedContactId} and source = 'erasure'`);
    return rows;
  }).catch(() => []);
  if (intents.some((i) => i.status === 'pending')) return 'pending';
  if (intents.some((i) => i.inconclusive)) return 'inconclusive';
  if (intents.length > 0) return 'completed';
  return 'not_applicable';
}

export interface ProcessErasureRequestOptions {
  keyring: SuppressionKeyring | null;
  limits?: ErasureAsyncLimits;
  /** Orçamento restante do tique (ms); sem ele, o orçamento próprio. */
  timeBudgetMs?: number;
  /** Somente testes: para após N chamadas de fase (crash entre fases). */
  maxPhaseCalls?: number;
  executor?: 'tick' | 'manual';
}

/**
 * Processa UMA solicitação fase a fase até concluir, falhar, divergir no
 * fechamento (volta no próximo tique), ser recusada, errar ou estourar o
 * orçamento. Cada fase é uma transação própria com progresso durável.
 */
export async function processErasureRequest(
  db: Database,
  organizationId: string,
  requestId: string,
  options: ProcessErasureRequestOptions,
): Promise<ProcessErasureRequestResult> {
  const keyring = requireKeyring(options.keyring);
  const limits: Required<ErasureAsyncLimits> = {
    batchSize: options.limits?.batchSize ?? ERASURE_ASYNC_LIMITS.batchSize,
    perPhaseStatementTimeoutMs:
      options.limits?.perPhaseStatementTimeoutMs ?? ERASURE_ASYNC_LIMITS.perPhaseStatementTimeoutMs,
    perPhaseLockTimeoutMs:
      options.limits?.perPhaseLockTimeoutMs ?? ERASURE_ASYNC_LIMITS.perPhaseLockTimeoutMs,
    totalBudgetMs: options.limits?.totalBudgetMs ?? ERASURE_ASYNC_LIMITS.totalBudgetMs,
    maxRequestsPerTick:
      options.limits?.maxRequestsPerTick ?? ERASURE_ASYNC_LIMITS.maxRequestsPerTick,
    maxClosingRounds: options.limits?.maxClosingRounds ?? ERASURE_ASYNC_LIMITS.maxClosingRounds,
  };
  const budgetMs = options.timeBudgetMs ?? limits.totalBudgetMs;
  const startedAt = performance.now();
  const executor = options.executor ?? 'tick';
  let phaseCalls = 0;
  const base = { requestId, organizationId };

  for (;;) {
    if (options.maxPhaseCalls !== undefined && phaseCalls >= options.maxPhaseCalls) {
      return { ...base, outcome: 'paused', phaseCalls };
    }
    if (performance.now() - startedAt > budgetMs) {
      logJson('erasure_async_request_budget_exhausted', { ...base, executor, phaseCalls });
      return { ...base, outcome: 'budget_exhausted', phaseCalls };
    }
    let request: Awaited<ReturnType<typeof readRequest>>;
    try {
      request = await readRequest(db, organizationId, requestId);
    } catch (e) {
      const code = pgCode(e) ?? 'unknown';
      await recordPhaseError(db, organizationId, requestId, code);
      logJson('erasure_async_phase_failed', { ...base, executor, code, phaseCalls });
      return { ...base, outcome: 'error', errorCode: code, phaseCalls };
    }
    if (!request) {
      logJson('erasure_async_request_refused', {
        ...base,
        executor,
        refusal: 'refused_request_not_found',
      });
      return { ...base, outcome: 'refused', refusal: 'refused_request_not_found', phaseCalls };
    }
    if (request.status === 'completed') {
      return { ...base, outcome: 'completed', phaseCalls };
    }
    if (request.status === 'failed') {
      return { ...base, outcome: 'failed', phaseCalls };
    }

    let outcome: PhaseOutcome;
    try {
      phaseCalls += 1;
      switch (request.phase) {
        case 'suppressions':
          outcome = await runSuppressionsPhase(
            db,
            organizationId,
            requestId,
            request.contactId,
            keyring,
            limits,
          );
          break;
        case 'staging':
          outcome = await callPhaseFunction(db, organizationId, requestId, limits, (tx) =>
            phaseOutcomeOf(
              tx,
              sql`select app.async_erasure_staging(
                    ${requestId}::uuid, ${limits.batchSize}) as outcome`,
            ),
          );
          break;
        case 'deals':
          outcome = await callPhaseFunction(db, organizationId, requestId, limits, (tx) =>
            phaseOutcomeOf(
              tx,
              sql`select app.async_erasure_deals(
                    ${requestId}::uuid, ${limits.batchSize}) as outcome`,
            ),
          );
          break;
        case 'records':
          outcome = await callPhaseFunction(db, organizationId, requestId, limits, (tx) =>
            phaseOutcomeOf(
              tx,
              sql`select app.async_erasure_records(
                    ${requestId}::uuid, ${limits.batchSize}) as outcome`,
            ),
          );
          break;
        case 'closing': {
          const merged = await runClosingRescan(
            db,
            organizationId,
            requestId,
            request.contactId,
            request.identities ?? {},
            limits,
          );
          if (merged.outcome !== 'purge_jobs_merged') {
            outcome = merged;
            break;
          }
          outcome = await callPhaseFunction(db, organizationId, requestId, limits, (tx) =>
            phaseOutcomeOf(
              tx,
              sql`select app.async_erasure_closing(
                    ${requestId}::uuid, ${limits.maxClosingRounds}) as outcome`,
            ),
          );
          break;
        }
        case 'finalize':
          outcome = await callPhaseFunction(db, organizationId, requestId, limits, (tx) =>
            phaseOutcomeOf(
              tx,
              sql`select app.async_erasure_finalize(${requestId}::uuid) as outcome`,
            ),
          );
          break;
      }
    } catch (e) {
      const code = pgCode(e) ?? 'unknown';
      await recordPhaseError(db, organizationId, requestId, code);
      logJson('erasure_async_phase_failed', {
        ...base,
        executor,
        phase: request.phase,
        code,
        phaseCalls,
      });
      return { ...base, outcome: 'error', errorCode: code, phaseCalls };
    }

    logJson('erasure_async_phase', {
      ...base,
      executor,
      phase: request.phase,
      outcome: outcome.outcome,
      nextPhase: outcome.nextPhase ?? null,
      deleted: outcome.deleted ?? null,
      remaining: outcome.remaining ?? null,
      closingRounds: outcome.closingRounds ?? null,
    });

    if (outcome.outcome === 'completed') {
      const filePurge = await attemptAsyncSynchronousFilePurge(
        db,
        organizationId,
        outcome.contactId ?? request.contactId,
      );
      logJson('erasure_async_request_completed', {
        ...base,
        executor,
        intentsCreated: outcome.intentsCreated ?? 0,
        filePurge,
        phaseCalls,
      });
      return { ...base, outcome: 'completed', phaseCalls, filePurge };
    }
    if (outcome.outcome === 'failed') {
      logJson('erasure_async_request_failed', {
        ...base,
        executor,
        lastError: outcome.lastError ?? 'closing_divergence',
        closingRounds: outcome.closingRounds ?? null,
        phaseCalls,
      });
      return { ...base, outcome: 'failed', phaseCalls };
    }
    if (outcome.outcome === 'closing_divergence') {
      // Dados novos na janela: a solicitação voltou a suppressions (ou a
      // closing, vinda do finalize) e retoma no próximo tique — dar tempo
      // para a fonte estabilizar em vez de girar dentro do mesmo tique.
      await withTenant(db, organizationId, async (tx) => {
        await tx.execute(sql`
          update app.erasure_requests
             set status = 'pending', updated_at = now()
           where organization_id = ${organizationId} and id = ${requestId}
             and status = 'processing'`);
      }).catch(() => undefined);
      return { ...base, outcome: 'closing_divergence', phaseCalls };
    }
    if (outcome.outcome !== 'phase_completed') {
      // Recusa de função controlada: desfecho, sem attempts, sem retry.
      logJson('erasure_async_request_refused', {
        ...base,
        executor,
        phase: request.phase,
        refusal: outcome.outcome,
      });
      return { ...base, outcome: 'refused', refusal: outcome.outcome, phaseCalls };
    }
    if (
      outcome.nextPhase === request.phase &&
      (outcome.deleted ?? 0) === 0 &&
      (outcome.remaining ?? 0) > 0
    ) {
      // Defesa contra loop sem progresso (ex.: policy de DELETE ausente
      // faria a fase repetir para sempre dentro do orçamento): vira erro
      // transitório registrado (attempts+1, last_error só código) e a
      // solicitação volta a pending para o próximo tique/operador.
      await recordPhaseError(db, organizationId, requestId, 'no_progress');
      logJson('erasure_async_phase_failed', {
        ...base,
        executor,
        phase: request.phase,
        code: 'no_progress',
        phaseCalls,
      });
      return { ...base, outcome: 'error', errorCode: 'no_progress', phaseCalls };
    }
    // phase_completed: próxima fase (ou próximo lote da mesma) no loop,
    // respeitando orçamento e maxPhaseCalls.
  }
}

/**
 * Um tique do executor: descobre orgs, processa solicitações ativas das
 * mais antigas para as mais novas até o teto ou o orçamento. Erro de
 * descoberta propaga (fail-closed — o handler lança e o pg-boss retenta).
 */
export async function runErasureAsyncTick(
  db: Database,
  options: {
    keyring: SuppressionKeyring | null;
    limits?: ErasureAsyncLimits;
    executor?: 'tick' | 'manual';
  },
): Promise<ErasureAsyncTickResult> {
  const startedAt = performance.now();
  const totalBudgetMs = options.limits?.totalBudgetMs ?? ERASURE_ASYNC_LIMITS.totalBudgetMs;
  const maxRequests = options.limits?.maxRequestsPerTick ?? ERASURE_ASYNC_LIMITS.maxRequestsPerTick;
  const result: ErasureAsyncTickResult = {
    orgsProcessed: 0,
    requestsAttempted: 0,
    completed: 0,
    failed: 0,
    refused: 0,
    errors: 0,
    closingDivergences: 0,
    budgetExhausted: false,
    ms: 0,
  };
  const orgs = await listPendingErasureOrgs(db);
  for (const org of orgs) {
    const elapsed = performance.now() - startedAt;
    if (result.requestsAttempted >= maxRequests || elapsed >= totalBudgetMs) {
      result.budgetExhausted = true;
      break;
    }
    const requests = await listErasureRequests(db, org.organizationId, {
      limit: maxRequests - result.requestsAttempted,
    });
    result.orgsProcessed += 1;
    for (const request of requests) {
      const remainingMs = totalBudgetMs - (performance.now() - startedAt);
      if (remainingMs <= 0 || result.requestsAttempted >= maxRequests) {
        result.budgetExhausted = true;
        break;
      }
      result.requestsAttempted += 1;
      const r = await processErasureRequest(db, org.organizationId, request.id, {
        keyring: options.keyring,
        limits: options.limits,
        timeBudgetMs: remainingMs,
        executor: options.executor,
      });
      switch (r.outcome) {
        case 'completed':
          result.completed += 1;
          break;
        case 'failed':
          result.failed += 1;
          break;
        case 'refused':
          result.refused += 1;
          break;
        case 'error':
          result.errors += 1;
          break;
        case 'closing_divergence':
          result.closingDivergences += 1;
          break;
        case 'budget_exhausted':
          result.budgetExhausted = true;
          break;
        case 'paused':
          break;
      }
      if (r.outcome === 'budget_exhausted') break;
    }
  }
  result.ms = Math.round(performance.now() - startedAt);
  return result;
}

/**
 * Intervenção manual (D-9): recoloca uma solicitação `failed` em `pending`
 * via função controlada. Retorna o desfecho (`requeued` ou recusa).
 */
export async function requeueFailedErasureRequest(
  db: Database,
  organizationId: string,
  requestId: string,
): Promise<string> {
  return withTenant(db, organizationId, async (tx) => {
    const outcome = await phaseOutcomeOf(
      tx,
      sql`select app.async_erasure_requeue(${requestId}::uuid) as outcome`,
    );
    return outcome.outcome;
  });
}
