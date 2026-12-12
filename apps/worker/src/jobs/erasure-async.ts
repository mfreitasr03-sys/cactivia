import type { Job } from 'pg-boss';
import type { SuppressionKeyring } from '@retorna/core/config';
import {
  listPendingErasureOrgs,
  runErasureAsyncTick,
  type ErasureAsyncLimits,
} from '@retorna/core/policy';
import type { Database } from '@retorna/db';

/**
 * Handler da fila `retorna-erasure-async` (Etapa 2.7c-5, D-3): payload
 * vazio (a mensagem carrega só o tick); a tabela `app.erasure_requests` é
 * a única fonte da verdade. Erro de descoberta → lança (retry pelo
 * pg-boss, fail-closed: nenhuma solicitação é processada com lista
 * incompleta). Recusa/erro por solicitação é desfecho registrado no núcleo
 * (`attempts`/`last_error`), não falha do tique. Log JSON por tique, sem
 * PII (só contagens e códigos), no padrão `file_purge_sweep_*`.
 */

export interface ErasureAsyncHandlerOptions {
  keyring: SuppressionKeyring;
  limits?: ErasureAsyncLimits;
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

export function erasureAsyncHandler(db: Database, opts: ErasureAsyncHandlerOptions) {
  return async (jobs: Job<unknown>[]) => {
    for (const job of jobs) {
      const startedAt = Date.now();
      console.info(
        JSON.stringify({
          event: 'erasure_async_tick_started',
          tickJobId: job.id,
          startedAt: new Date(startedAt).toISOString(),
        }),
      );
      try {
        const result = await runErasureAsyncTick(db, {
          keyring: opts.keyring,
          limits: opts.limits,
        });
        // Idade da solicitação ativa mais antiga APÓS o tique (observável;
        // o alerta é o M8). Best-effort: falha aqui não invalida o tique.
        let oldestPendingAgeMs: number | null = null;
        try {
          const after = await listPendingErasureOrgs(db);
          oldestPendingAgeMs =
            after.length === 0 ? 0 : Date.now() - new Date(after[0]!.oldestPendingAt).getTime();
        } catch {
          oldestPendingAgeMs = null;
        }
        console.info(
          JSON.stringify({
            event: 'erasure_async_tick_completed',
            tickJobId: job.id,
            startedAt: new Date(startedAt).toISOString(),
            ms: Date.now() - startedAt,
            orgsProcessed: result.orgsProcessed,
            requestsAttempted: result.requestsAttempted,
            completed: result.completed,
            failed: result.failed,
            refused: result.refused,
            errors: result.errors,
            closingDivergences: result.closingDivergences,
            budgetExhausted: result.budgetExhausted,
            oldestPendingAgeMs,
          }),
        );
      } catch (e) {
        console.error(
          JSON.stringify({
            event: 'erasure_async_tick_failed',
            tickJobId: job.id,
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
