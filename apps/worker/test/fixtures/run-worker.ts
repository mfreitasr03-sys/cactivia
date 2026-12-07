// Processo filho dos testes de recuperação: mesmo createWorker do main.ts, com
// intervalos de supervisão curtos, fila de teste e simulação de processamento longo.
import { createWorker } from '../../src/worker';

const url = process.env.DATABASE_URL_WORKER;
if (!url) throw new Error('DATABASE_URL_WORKER ausente');
const w = createWorker({
  connectionString: url,
  name: `test-worker-${process.pid}`,
  pollingIntervalSeconds: 0.5,
  testQueueName: process.env.TEST_QUEUE,
  testHoldTransactionMs: Number(process.env.TEST_HOLD_MS ?? 0) || undefined,
  importHoldTransactionMs: Number(process.env.TEST_IMPORT_HOLD_MS ?? 0) || undefined,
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
