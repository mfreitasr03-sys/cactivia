import type { Job } from 'pg-boss';
import { z } from 'zod';
import { QUEUES } from '@retorna/core/jobs';
import type { SuppressionKeyring } from '@retorna/config';
import { ImportError, processImport } from '@retorna/core/imports';
import type { Database } from '@retorna/db';

/**
 * Handler da fila `retorna-import` (Etapa 2, PR 2.5c; §12.3/§12.10).
 *
 * O payload é dado não confiável: só carrega os dois apontadores. Toda a
 * lógica — staging, consolidação idempotente, falhas definitivas — vive em
 * `@retorna/core/imports` (`processImport`). Aqui só se traduz o desfecho
 * para o protocolo do pg-boss: desfecho definitivo = retornar (a mensagem é
 * confirmada); erro transitório = lançar (a fila tenta de novo, com o
 * backoff configurado na fila).
 */
export const importJobData = z.object({
  importJobId: z.string().uuid(),
  organizationId: z.string().uuid(),
});
export type ImportJobData = z.infer<typeof importJobData>;

export interface ImportHandlerOptions {
  /** Keyring de supressão (Etapa 2.7c-2): obrigatório — o gate falha fechado sem ele. */
  keyring: SuppressionKeyring;
  /** Somente testes: segura a transação de consolidação (simula queda no meio). */
  holdTransactionMs?: number;
}

export function importHandler(db: Database, opts: ImportHandlerOptions) {
  const retryLimit = QUEUES.import.options.retryLimit;
  return async (jobs: Job<unknown>[]) => {
    for (const job of jobs) {
      const parsed = importJobData.safeParse(job.data);
      if (!parsed.success) {
        // Payload malformado nunca terá sucesso: confirma e registra, sem retry.
        console.error(
          JSON.stringify({
            event: 'import_payload_invalid',
            jobId: job.id,
            queue: QUEUES.import.name,
          }),
        );
        continue;
      }
      try {
        const outcome = await processImport(db, parsed.data, {
          isLastAttempt: job.retryCount >= retryLimit,
          holdTransactionMs: opts.holdTransactionMs,
          keyring: opts.keyring,
        });
        if (outcome.status === 'failed' || outcome.status === 'job_not_found') {
          console.error(
            JSON.stringify({
              event: 'import_delivery_closed',
              queue: QUEUES.import.name,
              importJobId: parsed.data.importJobId,
              outcome: outcome.status,
              ...(outcome.status === 'failed'
                ? { stage: outcome.stage, reason: outcome.reason }
                : {}),
            }),
          );
        }
      } catch (e) {
        if (e instanceof ImportError && e.code === 'concurrent_modification') {
          // Disputa transitória (§12.11): a fila reentrega e a próxima
          // tentativa trabalha sobre o estado já confirmado.
          console.warn(
            JSON.stringify({
              event: 'import_concurrent_modification',
              queue: QUEUES.import.name,
              importJobId: parsed.data.importJobId,
              retryCount: job.retryCount,
            }),
          );
        }
        throw e;
      }
    }
  };
}
