import { sql } from 'drizzle-orm';
import type { Job } from 'pg-boss';
import { z } from 'zod';
import { QUEUES } from '@retorna/core/jobs';
import { runIdempotent, type Database } from '@retorna/db';

/**
 * Job técnico da Etapa 0: valida fila, idempotência e recuperação.
 * Não tem efeito comercial; grava apenas em ops.example_effects.
 */
export const exampleJobData = z.object({
  /** Chave de negócio: o efeito acontece no máximo uma vez por chave. */
  key: z.string().min(1).max(200),
});
export type ExampleJobData = z.infer<typeof exampleJobData>;

export interface ExampleHandlerOptions {
  /** Somente testes: segura a transação aberta para simular queda no meio do processamento. */
  holdTransactionMs?: number;
}

export function exampleHandler(db: Database, opts: ExampleHandlerOptions = {}) {
  return async (jobs: Job<unknown>[]) => {
    for (const job of jobs) {
      const data = exampleJobData.parse(job.data);
      await runIdempotent(db, `example:${data.key}`, QUEUES.example.name, async (tx) => {
        await tx.execute(sql`insert into ops.example_effects (key) values (${data.key})`);
        if (opts.holdTransactionMs) {
          await new Promise((r) => setTimeout(r, opts.holdTransactionMs));
        }
        return { jobId: job.id };
      });
    }
  };
}
