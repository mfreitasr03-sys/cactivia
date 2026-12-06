// Definição das filas (dados apenas). Criadas pelo papel de migração (@retorna/db);
// consumidas pelo worker via @retorna/core/jobs.

export interface QueueDefinition {
  name: string;
  options: {
    expireInSeconds: number;
    retryLimit: number;
    retryDelay: number;
    retryBackoff: boolean;
  };
}

/** Filas conhecidas. Criadas pelo papel de migração; o worker não cria filas. */
export const QUEUES = {
  /** Job técnico da Etapa 0 para validar fila, idempotência e recuperação. Sem efeito comercial. */
  example: {
    name: 'ops-example',
    options: { expireInSeconds: 60, retryLimit: 5, retryDelay: 5, retryBackoff: true },
  },
} as const satisfies Record<string, QueueDefinition>;

export const PGBOSS_SCHEMA = 'pgboss';
