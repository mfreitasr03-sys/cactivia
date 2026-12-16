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

export function exampleHandler(db: Database) {
  return async (jobs: Job<unknown>[]) => {
    for (const job of jobs) {
      const data = exampleJobData.parse(job.data);
      await runIdempotent(db, QUEUES.example.name, data.key, async (tx) => {
        await tx.execute(sql`insert into ops.example_effects (key) values (${data.key})`);
        return { jobId: job.id };
      });
    }
  };
}
