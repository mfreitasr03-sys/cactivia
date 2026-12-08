// Processo filho dos testes de recuperação: mesmo createWorker do main.ts, com
// intervalos de supervisão curtos, fila de teste e simulação de processamento longo.
import { parseSuppressionKeyring } from '@retorna/core/config';
import { createWorker } from '../../src/worker';

const url = process.env.DATABASE_URL_WORKER;
if (!url) throw new Error('DATABASE_URL_WORKER ausente');
// Espelha o main.ts (Etapa 2.7c-2): sem keyring válido o worker não inicia.
const keyring = parseSuppressionKeyring(
  process.env['SUPPRESSION_HMAC_KEYS'],
  process.env['SUPPRESSION_HMAC_CURRENT_VERSION'],
);
if (!keyring) throw new Error('SUPPRESSION_HMAC_KEYS ausente');
const w = createWorker({
  connectionString: url,
  suppressionKeyring: keyring,
  name: `test-worker-${process.pid}`,
  pollingIntervalSeconds: 0.5,
  // TEST_SWEEP=1: o filho trabalha as filas normais (inclui o sweep B1),
  // com cron curto e pausa entre jobs do sweep (testes L10/L11/L16).
  testQueueName: process.env.TEST_SWEEP ? undefined : process.env.TEST_QUEUE,
  testHoldTransactionMs: Number(process.env.TEST_HOLD_MS ?? 0) || undefined,
  importHoldTransactionMs: Number(process.env.TEST_IMPORT_HOLD_MS ?? 0) || undefined,
  sweepCronOverride: process.env.TEST_SWEEP_CRON || undefined,
  sweepHoldBetweenJobsMs: Number(process.env.TEST_SWEEP_HOLD_MS ?? 0) || undefined,
  bossOverrides: {
    superviseIntervalSeconds: 1,
    monitorIntervalSeconds: 1,
    maintenanceIntervalSeconds: 1,
  },
});
process.on('SIGTERM', () => {
  void w.stop(15_000).then(() => process.exit(0));
});
await w.start();
process.send?.('ready');
