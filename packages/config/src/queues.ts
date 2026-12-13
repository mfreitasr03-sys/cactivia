// Definição das filas (dados apenas). Criadas pelo papel de migração (@retorna/db);
// consumidas pelo worker via @retorna/core/jobs.

export interface QueueDefinition {
  name: string;
  options: {
    expireInSeconds: number;
    retryLimit: number;
    retryDelay: number;
    retryBackoff: boolean;
    /** Batimento esperado do worker (s); sem ele o monitor falha/reentrega. */
    heartbeatSeconds?: number;
    /** Fila que recebe o payload após esgotar os retries (dead-letter). */
    deadLetter?: string;
    retentionSeconds?: number;
    deleteAfterSeconds?: number;
  };
}

/** Filas conhecidas. Criadas pelo papel de migração; o worker não cria filas. */
export const QUEUES = {
  /** Job técnico da Etapa 0 para validar fila, idempotência e recuperação. Sem efeito comercial. */
  example: {
    name: 'ops-example',
    options: { expireInSeconds: 60, retryLimit: 5, retryDelay: 5, retryBackoff: true },
  },
  /**
   * Dead-letter da importação: payload que esgotou os retries fica visível
   * aqui para inspeção/replay manual, em vez de sumir como `failed` genérico.
   * Ninguém consome esta fila automaticamente.
   */
  importDeadLetter: {
    name: 'retorna-import-dead-letter',
    options: {
      expireInSeconds: 60,
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
      retentionSeconds: 1_209_600,
      deleteAfterSeconds: 604_800,
    },
  },
  /**
   * Pipeline de importação da Etapa 2 (PR 2.5, §12.3): payload mínimo
   * { importJobId, organizationId } — o organizationId é só localizador;
   * a autorização é revalidada pelo worker ao recarregar o job sob RLS.
   */
  import: {
    name: 'retorna-import',
    options: {
      expireInSeconds: 900,
      retryLimit: 3,
      retryDelay: 10,
      retryBackoff: true,
      // Heartbeat do lease (auditoria Pacote B): importação longa renova o
      // batimento a cada 30 s (worker); 120 s sem batimento = worker morto,
      // sem esperar os 900 s do lease nem reentregar em paralelo.
      heartbeatSeconds: 120,
      deadLetter: 'retorna-import-dead-letter',
    },
  },
  /**
   * Varredor de intenções de expurgo (Etapa 2.7c-3, B1/X1 — D-B1-1).
   * O payload do tique é vazio: a mensagem carrega só o relógio; a tabela
   * `app.file_purge_intents` é a única fonte da verdade. Opções conforme a
   * recomendação de D-B1-3 na especificação §5.2 (decisão D-B1-3 ainda
   * pendente): lease 600 s (acima do orçamento do tique, ~5 min), 1 retry
   * (a recuperação durável é o próximo tique), backoff.
   */
  sweep: {
    name: 'retorna-file-purge-sweep',
    options: { expireInSeconds: 600, retryLimit: 1, retryDelay: 60, retryBackoff: true },
  },
  /**
   * Executor de exclusão assíncrona (Etapa 2.7c-5, D-3 opção (a): fila
   * própria + schedule de 15 min, poll no padrão B1). O payload do tique é
   * vazio: a mensagem carrega só o relógio; a tabela
   * `app.erasure_requests` é a única fonte da verdade. Lease 600 s (acima
   * do orçamento do tique, 300 s), 1 retry com backoff — a recuperação
   * durável é o próximo tique (mesmos números do sweep, §2.3.6).
   */
  erasureAsync: {
    name: 'retorna-erasure-async',
    options: { expireInSeconds: 600, retryLimit: 1, retryDelay: 60, retryBackoff: true },
  },
  /**
   * Resposta do lead no WhatsApp (Pacote C): o webhook autenticado grava
   * telefone/corpo em `app.whatsapp_inbound_events` (RLS) e enfileira só
   * { organizationId, inboundEventId } — PII fora da fila, que não tem
   * RLS. O worker processa, classifica o sinal, aplica opt-out e apaga
   * o evento. A organização vem da instância no ambiente, nunca do corpo.
   */
  whatsappInbound: {
    name: 'retorna-whatsapp-inbound',
    options: { expireInSeconds: 600, retryLimit: 3, retryDelay: 30, retryBackoff: true },
  },
} as const satisfies Record<string, QueueDefinition>;

export const PGBOSS_SCHEMA = 'pgboss';
