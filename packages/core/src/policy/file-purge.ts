import { performance } from 'node:perf_hooks';
import { sql } from 'drizzle-orm';
import { pgErrorCode, type Tx } from '@retorna/db';
import { erasurePurgedMetadata, recordAudit, type AuditActor } from '../audit';

/**
 * Expurgo de arquivos pós-exclusão (S1, 2.7c-3b) — lógica compartilhada
 * entre a tentativa síncrona da web (withMember, ator `user`) e a variante
 * pós-fechamento do executor assíncrono (withTenant, ator `system`). O
 * executor de transação é injetado (`run`), mesma técnica de
 * discoverRawMatchesWith: nenhum dos dois contextos vaza para cá, e as
 * semânticas de falha de cada fluxo ficam nos wrappers — aqui, falha da
 * consulta inicial PROPAGA; quem engole é o wrapper assíncrono.
 *
 * Cada job roda em transação própria (F1 + registro do evento em transação
 * SEPARADA: se o evento falhar, o expurgo NÃO desfaz — o reconciliador
 * completa depois). Recusa/timeout ⇒ a intenção fica `pending` e a fase
 * segue. Log JSON por falha (só ids/contagens, sem PII), pelo canal do
 * chamador.
 */

/**
 * Agregado do expurgo de arquivos (2.7c-3b, W1 §4.6 do refinamento):
 * computado DAS INTENÇÕES PERSISTIDAS após S1, nunca do sinal transitório
 * v_files da 0019. Regras: ≥1 intenção `pending` ⇒ 'pending'; sem `pending`
 * mas ≥1 `inconclusive` ⇒ 'inconclusive'; sem `pending`/inconclusivo e ≥1
 * intenção (`completed` ou `not_applicable`) ⇒ 'completed'; nenhuma intenção
 * ⇒ 'not_applicable'. `not_applicable` conta como resolvido: F1 só marca
 * assim quando não havia nada a expurgar.
 */
export type FilePurgeAggregate = 'completed' | 'pending' | 'not_applicable' | 'inconclusive';

/**
 * Tetos da tentativa síncrona S1 (plano §6.1; valores iniciais, a fixar
 * por medição no benchmark §9.4 — ver docs/development/etapa-2-7c-3.md).
 */
export interface FilePurgeS1Limits {
  /** Orçamento total da fase síncrona (ms). */
  totalBudgetMs: number;
  /** statement_timeout de cada chamada a F1 (ms). */
  perJobStatementTimeoutMs: number;
  /** Teto de jobs por requisição. */
  maxJobsPerRequest: number;
}

export const FILE_PURGE_S1_LIMITS: FilePurgeS1Limits = {
  totalBudgetMs: 10_000,
  perJobStatementTimeoutMs: 10_000,
  maxJobsPerRequest: 10,
};

export interface SynchronousPurgeResult {
  attempted: number;
  purged: { importJobId: string; filesDeleted: number; rowsDeleted: number }[];
  leftPending: number;
  eventsRecorded: number;
}

/** Executor de transação do chamador (withMember ou withTenant). */
export type FilePurgeRun = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

export interface AttemptFilePurgeInput {
  organizationId: string;
  actor: AuditActor;
  erasedContactId: string;
  limits: FilePurgeS1Limits;
  /** Nomes de evento de log do fluxo chamador (síncrono × assíncrono). */
  logEvents: { purgeFailed: string; eventFailed: string };
  /** Canal de log do chamador (console.error na web, logJson no worker). */
  log: (event: string, fields: Record<string, unknown>) => void;
}

/**
 * Tentativa S1: expurga os jobs terminais com intenção `pending` desta
 * exclusão, com orçamento próprio. Nunca lança por falha de job ou de
 * evento; a falha da consulta inicial propaga para o wrapper decidir.
 */
export async function attemptFilePurge(
  run: FilePurgeRun,
  input: AttemptFilePurgeInput,
): Promise<SynchronousPurgeResult> {
  const { organizationId, actor, erasedContactId, limits, logEvents, log } = input;
  const startedAt = performance.now();
  const candidates = await run(async (tx) => {
    const { rows } = await tx.execute<{
      importJobId: string;
      status: string;
      completedAt: string | null;
    }>(sql`
      select i.import_job_id as "importJobId", j.status, j.completed_at as "completedAt"
        from app.file_purge_intents i
        join app.import_jobs j on j.id = i.import_job_id
       where i.organization_id = ${organizationId}
         and i.erased_contact_id = ${erasedContactId}
         and i.source = 'erasure'
         and i.status = 'pending'
       order by i.import_job_id
       limit ${limits.maxJobsPerRequest}`);
    return rows;
  });
  const terminal = candidates.filter(
    (c) => c.status === 'completed' || (c.status === 'failed' && c.completedAt !== null),
  );
  const result: SynchronousPurgeResult = {
    attempted: 0,
    purged: [],
    leftPending: candidates.length,
    eventsRecorded: 0,
  };
  for (const job of terminal) {
    if (performance.now() - startedAt > limits.totalBudgetMs) break;
    result.attempted += 1;
    let outcome: {
      outcome?: string;
      filesDeleted?: number;
      rowsDeleted?: number;
      intentsCompleted?: number;
      intentsNotApplicable?: number;
    } | null = null;
    try {
      outcome = await run(async (tx) => {
        await tx.execute(
          sql`select set_config('statement_timeout', ${String(limits.perJobStatementTimeoutMs)}, true)`,
        );
        const { rows } = await tx.execute<{ outcome: unknown }>(sql`
          select app.purge_import_job_files(${job.importJobId}::uuid) as outcome`);
        return rows[0]?.outcome as typeof outcome;
      });
    } catch (e) {
      log(logEvents.purgeFailed, {
        organizationId,
        importJobId: job.importJobId,
        code: pgErrorCode(e),
      });
      continue;
    }
    if (!outcome || outcome.outcome !== 'purged') continue;
    const purged = {
      importJobId: job.importJobId,
      filesDeleted: outcome.filesDeleted ?? 0,
      rowsDeleted: outcome.rowsDeleted ?? 0,
    };
    result.purged.push(purged);
    result.leftPending -= 1;
    try {
      await run(async (tx) => {
        await recordAudit(tx, {
          organizationId,
          actor,
          action: 'import.erasure_purged',
          entityType: 'import_job',
          entityId: job.importJobId,
          metadata: erasurePurgedMetadata({
            filesDeleted: purged.filesDeleted,
            rowsDeleted: purged.rowsDeleted,
            intentsCompleted: outcome.intentsCompleted ?? 0,
            intentsNotApplicable: outcome.intentsNotApplicable ?? 0,
            purgedAt: new Date().toISOString(),
          }),
        });
      });
      result.eventsRecorded += 1;
    } catch (e) {
      log(logEvents.eventFailed, {
        organizationId,
        importJobId: job.importJobId,
        code: pgErrorCode(e),
      });
    }
  }
  return result;
}

/**
 * Agregado 2.7c-3b (W1 §4.6): computado DAS INTENÇÕES PERSISTIDAS
 * (source='erasure') desta exclusão, após S1.
 */
export async function computeFilePurgeAggregateWith(
  run: FilePurgeRun,
  organizationId: string,
  erasedContactId: string,
): Promise<FilePurgeAggregate> {
  const intents = await run(async (tx) => {
    const { rows } = await tx.execute<{ status: string; inconclusive: boolean }>(sql`
      select status, inconclusive
        from app.file_purge_intents
       where organization_id = ${organizationId}
         and erased_contact_id = ${erasedContactId}
         and source = 'erasure'`);
    return rows;
  });
  if (intents.some((i) => i.status === 'pending')) return 'pending';
  if (intents.some((i) => i.inconclusive)) return 'inconclusive';
  if (intents.length > 0) return 'completed';
  return 'not_applicable';
}
