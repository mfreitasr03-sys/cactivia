/**
 * Tarefa administrativa de expurgo da importação (§12.13, PR 2.5d; B1/X1).
 *
 * Modo retenção (2.5d, papel de migração — nunca web/worker):
 *   pnpm --filter @retorna/core purge:imports -- --org <uuid> [--org <uuid>] [--days 30]
 *
 * Para cada organização informada, apaga partes e staging dos jobs
 * concluídos há mais de `--days` dias (provisório de 30, D3/PD-13) e
 * registra o expurgo em auditoria. Jobs, declarações, atestados, dados
 * canônicos e chaves de idempotência permanecem. Reexecutar é seguro:
 * job já expurgado não é mais candidato.
 *
 * Modo por exclusão X1 (B1/X1, §6 — backstop manual do varredor):
 *   pnpm --filter @retorna/core purge:imports -- --erasure-pending --org <uuid>
 *       [--job <uuid>] [--limit 100] [--dry-run]
 *
 * Expurga, via F1, os jobs terminais com intenção `pending` de UMA org
 * (opção (i) de D-B1-4 — recomendação da especificação seguida, decisão
 * ainda pendente: F1 via conexão worker; o papel migrador fica só como
 * identidade de invocação do script e NENHUMA conexão do migrador é
 * exigida neste modo). `--job` limita a um único job; `--limit` é o teto
 * por invocação (padrão 100, os mais antigos primeiro); `--dry-run` lista
 * os candidatos sem executar F1 e sem gravar evento. Sem `--org` (ou com
 * mais de uma), sem `--job` bem-formado, ou sem `DATABASE_URL_WORKER`, o
 * script sai com erro ANTES de expurgar — fail-closed antes de qualquer
 * efeito. O resumo sai em stdout como uma linha JSON (§9.3).
 */
import { z } from 'zod';
import { loadEnv, migratorEnvSchema } from '@retorna/config';
import { createDatabase } from '@retorna/db';
import {
  FILE_PURGE_SWEEP_LIMITS,
  listPendingPurgeIntents,
  purgeExpiredImportData,
  sweepPendingPurges,
} from '../src/imports';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Só a conexão worker é exigida no modo por exclusão (opção (i)): o CLI
 * NÃO carrega `migratorEnvSchema` (que exige `DATABASE_URL_MIGRATOR`) nem
 * `workerEnvSchema` (que exige `SUPPRESSION_HMAC_KEYS`, irrelevantes aqui).
 */
const workerOnlyEnvSchema = z.object({
  APP_ENV: z.enum(['local', 'test', 'staging', 'production']),
  DATABASE_URL_WORKER: z
    .string()
    .min(1)
    .refine((v) => /^postgres(ql)?:\/\//.test(v), 'deve ser uma URL postgres://'),
});

interface Args {
  orgs: string[];
  days?: number;
  erasurePending: boolean;
  job?: string;
  limit?: number;
  dryRun: boolean;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const orgs: string[] = [];
  let days: number | undefined;
  let erasurePending = false;
  let job: string | undefined;
  let limit: number | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--org' && argv[i + 1]) orgs.push(argv[++i]!);
    else if (argv[i] === '--days' && argv[i + 1]) days = Number(argv[++i]);
    else if (argv[i] === '--erasure-pending') erasurePending = true;
    else if (argv[i] === '--job' && argv[i + 1]) job = argv[++i];
    else if (argv[i] === '--limit' && argv[i + 1]) limit = Number(argv[++i]);
    else if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.info(
        'uso: purge-imports --org <uuid> [--org <uuid>] [--days 30]\n' +
          '     purge-imports --erasure-pending --org <uuid> [--job <uuid>] [--limit 100] [--dry-run]',
      );
      process.exit(0);
    } else {
      fail(`argumento desconhecido: ${argv[i]}`);
    }
  }
  return { orgs, days, erasurePending, job, limit, dryRun };
}

async function runErasurePending(args: Args): Promise<void> {
  // Validação de argumentos ANTES de qualquer leitura de intenções (§6.2 passo 1).
  if (args.orgs.length !== 1) {
    fail(
      'uso: purge-imports --erasure-pending --org <uuid> (exatamente uma organização por invocação)',
    );
  }
  const organizationId = args.orgs[0]!;
  if (!UUID_RE.test(organizationId)) fail('--org deve ser um UUID bem-formado');
  if (args.job !== undefined && !UUID_RE.test(args.job)) {
    fail('--job deve ser um UUID bem-formado');
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit <= 0)) {
    fail('--limit deve ser um inteiro positivo');
  }
  const limit = args.limit ?? FILE_PURGE_SWEEP_LIMITS.maxJobsPerTick;

  // Aquisição por modo (§6.2 passo 2, opção (i)): SÓ a conexão worker.
  // Falta de DATABASE_URL_WORKER ⇒ saída com erro antes de expurgar.
  const env = loadEnv(workerOnlyEnvSchema);
  const db = createDatabase(env.DATABASE_URL_WORKER, 'retorna-purge-imports-erasure');
  try {
    if (args.dryRun) {
      const candidates = await listPendingPurgeIntents(db, organizationId, {
        limit,
        jobId: args.job,
      });
      for (const c of candidates) {
        console.info(
          JSON.stringify({
            importJobId: c.importJobId,
            oldestPendingAt: c.oldestPendingAt,
            filesPresent: c.filesPresent,
            stagingRowsMatched: c.stagingRowsMatched,
          }),
        );
      }
      console.info(
        JSON.stringify({
          executor: 'manual',
          organizationId,
          jobsAttempted: candidates.length,
          purged: 0,
          skippedNonTerminal: 0,
          skippedUnconfirmed: 0,
          refusedNotFound: 0,
          errors: 0,
          dryRun: true,
        }),
      );
      return;
    }
    const r = await sweepPendingPurges(db, organizationId, {
      limit,
      timeBudgetMs: FILE_PURGE_SWEEP_LIMITS.totalBudgetMs,
      perJobStatementTimeoutMs: FILE_PURGE_SWEEP_LIMITS.perJobStatementTimeoutMs,
      jobId: args.job,
      executor: 'manual',
    });
    console.info(
      JSON.stringify({
        executor: 'manual',
        organizationId,
        jobsAttempted: r.attempted,
        purged: r.purged,
        skippedNonTerminal: r.skippedNonTerminal,
        skippedUnconfirmed: r.skippedUnconfirmed,
        refusedNotFound: r.refusedNotFound,
        errors: r.errors,
        dryRun: false,
      }),
    );
  } finally {
    await db.$client.end();
  }
}

async function runRetention(args: Args): Promise<void> {
  if (args.orgs.length === 0) {
    console.error('uso: purge-imports --org <uuid> [--org <uuid>] [--days 30]');
    process.exitCode = 1;
    return;
  }
  const env = loadEnv(migratorEnvSchema);
  const workerUrl = process.env['DATABASE_URL_WORKER'];
  if (!workerUrl) {
    console.error('DATABASE_URL_WORKER é necessária para o registro em auditoria do expurgo');
    process.exitCode = 1;
    return;
  }
  const db = createDatabase(env.DATABASE_URL_MIGRATOR, 'retorna-purge-imports');
  const auditDb = createDatabase(workerUrl, 'retorna-purge-imports-audit');
  try {
    for (const organizationId of args.orgs) {
      const { jobs, auditsRecorded } = await purgeExpiredImportData(db, organizationId, {
        retentionDays: args.days,
        auditDb,
      });
      for (const job of jobs) {
        console.info(
          `org ${organizationId} job ${job.importJobId}: ${job.filesDeleted} partes e ${job.rowsDeleted} linhas de staging expurgadas`,
        );
      }
      if (jobs.length === 0) console.info(`org ${organizationId}: nada a expurgar`);
      if (auditsRecorded > 0)
        console.info(
          `org ${organizationId}: ${auditsRecorded} registro(s) de auditoria gravado(s)`,
        );
    }
  } finally {
    await db.$client.end();
    await auditDb.$client.end();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.erasurePending) await runErasurePending(args);
  else await runRetention(args);
}

try {
  await main();
} catch (e) {
  // Falha fechada: mensagem (só nomes e motivos, nunca valores) + código não-zero.
  console.error(e instanceof Error ? e.message : 'erro desconhecido');
  process.exitCode = 1;
}
