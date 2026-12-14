/**
 * Fixture de teste (SLOP-04b) — cenários de crash/recuperação T3/T4.
 *
 * Chama `runMonitorCheck` diretamente, com as mesmas opções de banco e
 * os mesmos limiares D-1 do CLI de produção (`scripts/monitor-check.ts`
 * + CLI_ARGS do teste), injetando `onCheckpoint`. No checkpoint
 * solicitado via `MONITOR_TEST_CRASH_CHECKPOINT` (variável exclusiva
 * deste fixture), mata o próprio processo com SIGKILL — reproduzindo,
 * só em teste, o crash que antes era disparado pelo mecanismo removido
 * do caminho de produção. Nenhum mecanismo equivalente existe em
 * produção: o CLI real não injeta callback algum.
 */
import { loadEnv, monitorEnvSchema } from '@retorna/config';
import { createDatabase } from '@retorna/db';
import { runMonitorCheck, type MonitorCheckpoint } from '../../src/imports/monitor';

const requested = process.env['MONITOR_TEST_CRASH_CHECKPOINT'];

function crashAt(point: MonitorCheckpoint): undefined {
  if (requested === point) process.kill(process.pid, 'SIGKILL');
}

async function main(): Promise<void> {
  const env = loadEnv(monitorEnvSchema);
  const db = createDatabase(env.DATABASE_URL_MONITOR, 'retorna-monitor-check', {
    statementTimeoutMs: 10_000,
    idleInTransactionSessionTimeoutMs: 70_000,
    queryTimeoutMs: 60_000,
  });
  try {
    const outcome = await runMonitorCheck(db, {
      maxPendingAgeMinutes: 30,
      maxNoSuccessMinutes: 15,
      maxHeartbeatAgeSeconds: 90,
      skewWindowMinutes: 60,
      maxErasureRequestAgeMinutes: 30,
      heartbeatUrl: env.UPTIMEROBOT_HEARTBEAT_URL,
      onCheckpoint: crashAt,
    });
    process.exitCode = outcome.exitCode;
  } finally {
    await db.$client.end();
  }
}

try {
  await main();
} catch (e) {
  console.error(e instanceof Error ? e.message : 'erro desconhecido');
  process.exitCode = 1;
}
