/**
 * Tarefa administrativa de expurgo da importação (§12.13, PR 2.5d).
 *
 * Uso (papel de migração — nunca web/worker):
 *   pnpm --filter @retorna/core purge:imports -- --org <uuid> [--org <uuid>] [--days 30]
 *
 * Para cada organização informada, apaga partes e staging dos jobs
 * concluídos há mais de `--days` dias (provisório de 30, D3/PD-13) e
 * registra o expurgo em auditoria. Jobs, declarações, atestados, dados
 * canônicos e chaves de idempotência permanecem. Reexecutar é seguro:
 * job já expurgado não é mais candidato.
 */
import { loadEnv, migratorEnvSchema } from '@retorna/config';
import { createDatabase } from '@retorna/db';
import { purgeExpiredImportData } from '../src/imports/purge';

function parseArgs(argv: string[]): { orgs: string[]; days?: number } {
  const orgs: string[] = [];
  let days: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--org' && argv[i + 1]) orgs.push(argv[++i]!);
    else if (argv[i] === '--days' && argv[i + 1]) days = Number(argv[++i]);
  }
  return { orgs, days };
}

async function main(): Promise<void> {
  const { orgs, days } = parseArgs(process.argv.slice(2));
  if (orgs.length === 0) {
    console.error('uso: purge-imports --org <uuid> [--org <uuid>] [--days 30]');
    process.exitCode = 1;
    return;
  }
  const env = loadEnv(migratorEnvSchema);
  const db = createDatabase(env.DATABASE_URL_MIGRATOR, 'retorna-purge-imports');
  try {
    for (const organizationId of orgs) {
      const { jobs } = await purgeExpiredImportData(db, organizationId, {
        retentionDays: days,
      });
      for (const job of jobs) {
        console.info(
          `org ${organizationId} job ${job.importJobId}: ${job.filesDeleted} partes e ${job.rowsDeleted} linhas de staging expurgadas`,
        );
      }
      if (jobs.length === 0) console.info(`org ${organizationId}: nada a expurgar`);
    }
  } finally {
    await db.$client.end();
  }
}

await main();
