import { PgBoss } from 'pg-boss';
import { sql } from 'drizzle-orm';
import { PGBOSS_SCHEMA, QUEUES } from '@retorna/core/jobs';
import type { ImportPublisher, ImportPublisherJob } from '@retorna/core/imports';
import { getDb } from './db';
import { getEnv } from './env';

const globalForQueue = globalThis as unknown as { retornaBoss?: Promise<PgBoss> };

/**
 * Produtor pg-boss da web (PR 2.5b): só publica. Não cria esquema nem filas e
 * não supervisiona — criação é do papel de migração, consumo é do worker.
 * Padrão de opções do cliente de testes do worker (apps/worker/test/helpers).
 */
function startBoss(): Promise<PgBoss> {
  const env = getEnv();
  const boss = new PgBoss({
    connectionString: env['DATABASE_URL_APP'],
    application_name: 'retorna-web',
    schema: PGBOSS_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', () => undefined);
  return boss.start().then(() => boss);
}

function getBoss(): Promise<PgBoss> {
  if (!globalForQueue.retornaBoss) {
    const pending = startBoss();
    globalForQueue.retornaBoss = pending;
    // Falha transitória de start não envenena o singleton: sem limpar o
    // cache, toda chamada futura reusaria a mesma promessa rejeitada e o
    // produtor nunca se recuperaria sem reiniciar o processo. A limpeza só
    // vale se o cache ainda for ESTA promessa (stopImportPublisher ou um
    // novo start podem ter trocado o valor nesse meio-tempo).
    pending.catch(() => {
      if (globalForQueue.retornaBoss === pending) globalForQueue.retornaBoss = undefined;
    });
  }
  return globalForQueue.retornaBoss;
}

export function getImportPublisher(): ImportPublisher {
  const bossPromise = getBoss();
  return {
    async send(queueName, data, options) {
      const boss = await bossPromise;
      return boss.send(queueName, data, options);
    },
    async getJobById(id, tx) {
      // Leitura direta por PK (a web tem SELECT no esquema pgboss): enxerga a
      // mensagem em qualquer fila, o que a validação de identidade exige.
      // Com `tx`, reusa a conexão da transação do chamador — ler pelo pool
      // aqui deadlockaria com o pool todo ocupado por transações esperando
      // esta leitura (auditoria minuciosa 2026-12-13, item 2.1).
      const executor = tx ?? getDb();
      const { rows } = await executor.execute<ImportPublisherJob>(sql`
        select id, name, state, data from pgboss.job where id = ${id}`);
      return rows[0];
    },
  };
}

/** Somente para testes: encerra o produtor e limpa o singleton. */
export async function stopImportPublisher(): Promise<void> {
  const pending = globalForQueue.retornaBoss;
  globalForQueue.retornaBoss = undefined;
  if (pending) {
    const boss = await pending.catch(() => undefined);
    await boss?.stop({ graceful: true, close: true, timeout: 10_000 }).catch(() => undefined);
  }
}

export { QUEUES };

/**
 * Publicador da resposta do lead (fase WhatsApp): o webhook autenticado só
 * enfileira; o worker grava conversa, sinal e opt-out em contexto de
 * sistema. `singletonKey` por id do provedor evita duplicar a fila em
 * reentrega do webhook (a gravação também é idempotente no núcleo).
 */
export function publishWhatsAppInbound(payload: {
  organizationId: string;
  phone: string;
  body: string;
  provider: string;
  providerMessageId: string;
}): Promise<string | null> {
  return getBoss().then((boss) =>
    boss.send(QUEUES.whatsappInbound.name, payload, {
      singletonKey: `${payload.organizationId}:${payload.provider}:${payload.providerMessageId}`,
    }),
  );
}
