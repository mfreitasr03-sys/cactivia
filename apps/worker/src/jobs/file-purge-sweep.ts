import type { Job } from 'pg-boss';
import {
  FILE_PURGE_SWEEP_LIMITS,
  listPendingPurgeOrgs,
  reconcileQueuedImports,
  sweepPendingPurges,
  type FilePurgeSweepLimits,
  type ImportPublisher,
} from '@retorna/core/imports';
import { purgeStaleWhatsAppInboundEvents } from '@retorna/core/messaging';
import type { Database } from '@retorna/db';

/**
 * Handler da fila `retorna-file-purge-sweep` (Etapa 2.7c-3, B1 — §5.4).
 *
 * Esqueleto de `import.ts:27-83`: payload vazio (a mensagem carrega só o
 * tick); erro transitório → lança (retry pelo pg-boss); recusa por job
 * (`refused_*`) → retorna (confirma) — a recusa é desfecho por job, não
 * falha do tique. Se a descoberta falhar, o tique falha fechado: nenhuma
 * org é processada (lista incompleta seria drenagem parcial silenciosa).
 *
 * M7 NÃO roda no tique (D-B1-7 — recomendação da especificação seguida,
 * decisão ainda pendente): a detecção é só por consulta manual.
 */

export interface FilePurgeSweepHandlerOptions {
  limits?: FilePurgeSweepLimits;
  /** Somente testes: pausa entre jobs do sweep (simula tique longo). */
  holdBetweenJobsMs?: number;
  /**
   * Publicador da fila de importação (Pacote B): com ele, cada tique também
   * reconcilia importações presas em `queued` sem mensagem. Sem publicador
   * (testes unitários do sweep), o reconciliador não roda.
   */
  importPublisher?: ImportPublisher;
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

export function filePurgeSweepHandler(db: Database, opts: FilePurgeSweepHandlerOptions = {}) {
  const limits = {
    maxJobsPerTick: opts.limits?.maxJobsPerTick ?? FILE_PURGE_SWEEP_LIMITS.maxJobsPerTick,
    totalBudgetMs: opts.limits?.totalBudgetMs ?? FILE_PURGE_SWEEP_LIMITS.totalBudgetMs,
    perJobStatementTimeoutMs:
      opts.limits?.perJobStatementTimeoutMs ?? FILE_PURGE_SWEEP_LIMITS.perJobStatementTimeoutMs,
  };
  return async (jobs: Job<unknown>[]) => {
    for (const job of jobs) {
      const startedAt = Date.now();
      const sweepJobId = job.id;
      console.info(
        JSON.stringify({
          event: 'file_purge_sweep_started',
          sweepJobId,
          startedAt: new Date(startedAt).toISOString(),
        }),
      );
      try {
        const orgs = await listPendingPurgeOrgs(db);
        let remaining = limits.maxJobsPerTick;
        const totals = {
          orgsProcessed: 0,
          jobsAttempted: 0,
          purged: 0,
          skippedNonTerminal: 0,
          skippedUnconfirmed: 0,
          refusedNotFound: 0,
          refusedWrongOrg: 0,
          errors: 0,
        };
        for (const org of orgs) {
          const elapsed = Date.now() - startedAt;
          if (remaining <= 0 || elapsed >= limits.totalBudgetMs) break;
          const r = await sweepPendingPurges(db, org.organizationId, {
            limit: remaining,
            timeBudgetMs: limits.totalBudgetMs - elapsed,
            perJobStatementTimeoutMs: limits.perJobStatementTimeoutMs,
          });
          totals.orgsProcessed += 1;
          totals.jobsAttempted += r.attempted;
          totals.purged += r.purged;
          totals.skippedNonTerminal += r.skippedNonTerminal;
          totals.skippedUnconfirmed += r.skippedUnconfirmed;
          totals.refusedNotFound += r.refusedNotFound;
          totals.refusedWrongOrg += r.refusedWrongOrg;
          totals.errors += r.errors;
          remaining -= r.attempted;
          if (opts.holdBetweenJobsMs) {
            await new Promise((resolve) => setTimeout(resolve, opts.holdBetweenJobsMs));
          }
        }
        // Reconciliador de `queued` (Pacote B): republica importações cuja
        // mensagem se perdeu. Best-effort por tique — falha aqui não invalida
        // o expurgo já executado; o próximo tique retenta.
        if (opts.importPublisher) {
          try {
            await reconcileQueuedImports(db, opts.importPublisher);
          } catch (e) {
            console.error(
              JSON.stringify({
                event: 'import_reconcile_failed',
                sweepJobId,
                code: pgCode(e),
              }),
            );
          }
        }
        // Expurgo de PII staged do WhatsApp por idade (Pacote C):
        // evento inbound > 1 dia sem processamento sai do banco.
        // Best-effort por tique, como o reconciliador.
        try {
          const purgedStaleInbound = await purgeStaleWhatsAppInboundEvents(db);
          if (purgedStaleInbound > 0) {
            console.info(
              JSON.stringify({ event: 'whatsapp_inbound_stale_purged', purgedStaleInbound }),
            );
          }
        } catch (e) {
          console.error(
            JSON.stringify({
              event: 'whatsapp_inbound_stale_purge_failed',
              sweepJobId,
              code: pgCode(e),
            }),
          );
        }
        // Idade da `pending` mais antiga APÓS o tique (observável do nível 4).
        // Best-effort: falha aqui não invalida o tique já executado.
        let oldestPendingAgeMs: number | null = null;
        try {
          const after = await listPendingPurgeOrgs(db);
          oldestPendingAgeMs =
            after.length === 0 ? 0 : Date.now() - new Date(after[0]!.oldestPendingAt).getTime();
        } catch {
          oldestPendingAgeMs = null;
        }
        console.info(
          JSON.stringify({
            event: 'file_purge_sweep_completed',
            sweepJobId,
            startedAt: new Date(startedAt).toISOString(),
            ms: Date.now() - startedAt,
            ...totals,
            oldestPendingAgeMs,
          }),
        );
      } catch (e) {
        console.error(
          JSON.stringify({
            event: 'file_purge_sweep_failed',
            sweepJobId,
            startedAt: new Date(startedAt).toISOString(),
            ms: Date.now() - startedAt,
            code: pgCode(e),
          }),
        );
        throw e;
      }
    }
  };
}
