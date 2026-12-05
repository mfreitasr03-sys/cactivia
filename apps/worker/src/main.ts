import { loadEnv, workerEnvSchema } from '@retorna/core/config';
import { createWorker } from './worker.js';

const env = loadEnv(workerEnvSchema);
const worker = createWorker({ connectionString: env.DATABASE_URL_WORKER });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.info(`Worker recebeu ${signal}; encerrando com segurança...`);
  try {
    await worker.stop();
    process.exit(0);
  } catch (e) {
    console.error('Falha ao encerrar o worker:', (e as Error).message);
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await worker.start();
console.info(`Worker iniciado (APP_ENV=${env.APP_ENV}).`);
