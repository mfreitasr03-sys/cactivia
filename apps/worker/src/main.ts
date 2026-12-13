import { loadEnv, parseSuppressionKeyring, workerEnvSchema } from '@retorna/core/config';
import { startHealthServer, type HealthServer } from './health';
import { createWorker } from './worker';

const env = loadEnv(workerEnvSchema);
// Fail-fast (Etapa 2.7c-2): sem keyring válido o worker não inicia — o gate
// anti-ressurreição falha fechado sem ele.
const keyring = parseSuppressionKeyring(
  env.SUPPRESSION_HMAC_KEYS,
  env.SUPPRESSION_HMAC_CURRENT_VERSION,
);
if (!keyring) throw new Error('keyring de supressão ausente (SUPPRESSION_HMAC_KEYS)');
const worker = createWorker({
  connectionString: env.DATABASE_URL_WORKER,
  suppressionKeyring: keyring,
  // Retenção (2.7c-4): só os prazos explicitamente definidos executam;
  // sem nenhuma RETENTION_*_DAYS o varredor fica desligado (PD-13).
  retention: {
    erasureRequestsDays: env.RETENTION_ERASURE_REQUESTS_DAYS,
    rawDays: env.RETENTION_RAW_DAYS,
    inboundDays: env.RETENTION_INBOUND_DAYS,
  },
});

let health: HealthServer | undefined;
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.info(`Worker recebeu ${signal}; encerrando com segurança...`);
  try {
    await health?.stop();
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
// Health HTTP só quando a hospedagem define PORT (ex.: Render free).
// Sem PORT, nenhuma porta é aberta — comportamento anterior intacto.
if (env.PORT !== undefined) {
  health = await startHealthServer(env.PORT, () => worker.isReady());
  console.info(`Health HTTP escutando na porta ${health.port} (/health).`);
}
console.info(`Worker iniciado (APP_ENV=${env.APP_ENV}).`);
