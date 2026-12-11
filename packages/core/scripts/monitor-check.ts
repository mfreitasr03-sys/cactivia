/**
 * Executor de monitoramento G-21/G-22 (CactivIA) — CLI fino.
 *
 * Uso (o Render Cron passa os limiares explicitamente; TODOS são
 * obrigatórios, sem defaults — falta → falha fechada ANTES de conectar):
 *   pnpm --filter @retorna/core monitor:check -- \
 *     --max-pending-age-minutes 30 --max-no-success-minutes 15 \
 *     --max-heartbeat-age-seconds 90 --skew-window-minutes 60 \
 *     --max-erasure-request-age-minutes 30 [--dry-run]
 *
 * Limiares (D-1): M1 idade > `--max-pending-age-minutes`; M2 job travado
 * e M4 sem sucesso > `--max-no-success-minutes` (os dois são "> 1
 * intervalo" em D-1, por isso compartilham o valor); M3 qualquer failed;
 * M5 heartbeat mais velho que `--max-heartbeat-age-seconds`; M6 qualquer
 * warning `clock_skew` na janela; M7 qualquer ocorrência; M8 solicitação
 * de exclusão assíncrona ativa mais velha que
 * `--max-erasure-request-age-minutes` (2.7c-5, D-7: 2× o intervalo do
 * executor).
 *
 * Exit: 0 ok (ou execução ignorada por sobreposição); 2 breach com
 * `alert_due`; 1 erro operacional (sem ping). A orquestração, o veredito
 * e o ping vivem em `packages/core/src/imports/monitor.ts`; aqui só há
 * parse de args, env, conexão e exit code.
 *
 * Hook de teste `MONITOR_CRASH_POINT` (`after-lock` | `after-commit`):
 * honrado SOMENTE com `APP_ENV === 'test'` (ver `monitor.ts`) — SÓ para
 * testes, nunca em staging/produção.
 */
import { loadEnv, monitorEnvSchema } from '@retorna/config';
import { createDatabase } from '@retorna/db';
import { runMonitorCheck } from '../src/imports';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

interface Args {
  maxPendingAgeMinutes: number;
  maxNoSuccessMinutes: number;
  maxHeartbeatAgeSeconds: number;
  skewWindowMinutes: number;
  maxErasureRequestAgeMinutes: number;
  dryRun: boolean;
}

function parsePositiveInt(raw: string | undefined, flag: string): number {
  if (raw === undefined) fail(`${flag} é obrigatório`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) fail(`${flag} deve ser um inteiro positivo`);
  return n;
}

function parseArgs(argv: string[]): Args {
  let maxPendingAgeMinutes: number | undefined;
  let maxNoSuccessMinutes: number | undefined;
  let maxHeartbeatAgeSeconds: number | undefined;
  let skewWindowMinutes: number | undefined;
  let maxErasureRequestAgeMinutes: number | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') continue; // fim-de-opções do pnpm (`... monitor:check -- --max-...`)
    if (arg === '--max-pending-age-minutes')
      maxPendingAgeMinutes = parsePositiveInt(argv[++i], arg);
    else if (arg === '--max-no-success-minutes')
      maxNoSuccessMinutes = parsePositiveInt(argv[++i], arg);
    else if (arg === '--max-heartbeat-age-seconds')
      maxHeartbeatAgeSeconds = parsePositiveInt(argv[++i], arg);
    else if (arg === '--skew-window-minutes') skewWindowMinutes = parsePositiveInt(argv[++i], arg);
    else if (arg === '--max-erasure-request-age-minutes')
      maxErasureRequestAgeMinutes = parsePositiveInt(argv[++i], arg);
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      console.info(
        'uso: monitor-check --max-pending-age-minutes <n> --max-no-success-minutes <n> ' +
          '--max-heartbeat-age-seconds <n> --skew-window-minutes <n> ' +
          '--max-erasure-request-age-minutes <n> [--dry-run]',
      );
      process.exit(0);
    } else {
      fail(`argumento desconhecido: ${arg}`);
    }
  }
  if (maxPendingAgeMinutes === undefined) fail('--max-pending-age-minutes é obrigatório');
  if (maxNoSuccessMinutes === undefined) fail('--max-no-success-minutes é obrigatório');
  if (maxHeartbeatAgeSeconds === undefined) fail('--max-heartbeat-age-seconds é obrigatório');
  if (skewWindowMinutes === undefined) fail('--skew-window-minutes é obrigatório');
  if (maxErasureRequestAgeMinutes === undefined)
    fail('--max-erasure-request-age-minutes é obrigatório');
  return {
    maxPendingAgeMinutes,
    maxNoSuccessMinutes,
    maxHeartbeatAgeSeconds,
    skewWindowMinutes,
    maxErasureRequestAgeMinutes,
    dryRun,
  };
}

async function main(): Promise<void> {
  // Falha fechada ANTES de conectar: args, depois env.
  const args = parseArgs(process.argv.slice(2));
  const env = loadEnv(monitorEnvSchema);
  const db = createDatabase(env.DATABASE_URL_MONITOR, 'retorna-monitor-check', {
    statementTimeoutMs: 10_000,
    idleInTransactionSessionTimeoutMs: 70_000,
    queryTimeoutMs: 60_000,
  });
  try {
    const outcome = await runMonitorCheck(db, {
      maxPendingAgeMinutes: args.maxPendingAgeMinutes,
      maxNoSuccessMinutes: args.maxNoSuccessMinutes,
      maxHeartbeatAgeSeconds: args.maxHeartbeatAgeSeconds,
      skewWindowMinutes: args.skewWindowMinutes,
      maxErasureRequestAgeMinutes: args.maxErasureRequestAgeMinutes,
      dryRun: args.dryRun,
      heartbeatUrl: env.UPTIMEROBOT_HEARTBEAT_URL,
      appEnv: env.APP_ENV,
      crashPoint: process.env['MONITOR_CRASH_POINT'],
    });
    process.exitCode = outcome.exitCode;
  } finally {
    await db.$client.end();
  }
}

try {
  await main();
} catch (e) {
  // Falha fechada: mensagem (só nomes e motivos, nunca valores) + código não-zero.
  console.error(e instanceof Error ? e.message : 'erro desconhecido');
  process.exitCode = 1;
}
