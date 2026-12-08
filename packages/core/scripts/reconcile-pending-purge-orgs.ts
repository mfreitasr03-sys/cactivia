/**
 * Reconciliação manual do registro de descoberta de orgs com intenções de
 * expurgo pendentes (B1/X1, especificação §5.6.3-C (3)).
 *
 * Uso (operador humano, papel migrador — nunca web/worker):
 *   pnpm --filter @retorna/core reconcile:pending-purge-orgs -- --org <uuid> [--org <uuid>] [--dry-run]
 *
 * A migration 0023 NÃO faz backfill: ela roda como migrador sem GUC e
 * `app.file_purge_intents` tem FORCE RLS, então uma leitura de intenções
 * dentro da migration falharia. A tabela-registro nasce vazia e é
 * preenchida pela manutenção chamada por W1/G1/F1 nas transações
 * seguintes; intenções pendentes PREEXISTENTES (criadas antes da 0023)
 * só entram no registro por esta reconciliação — nunca por bypass.
 *
 * Para cada org informada: define o GUC (via `withTenant` na conexão do
 * migrador), recomputa o agregado real das intenções e compara com a linha
 * do registro (o migrador é dono da tabela em `ops` e a lê diretamente).
 * Sem `--dry-run`, executa a manutenção (`app.refresh_pending_purge_org()`,
 * o mesmo recompute de W1/G1/F1) e devolve o antes/depois. Cada linha de
 * saída é um JSON com `organizationId`, `registry`, `actual`, `inSync` e,
 * quando executada, `outcome` (`refreshed` | `cleared`).
 *
 * Código de saída: 0 quando todas as orgs terminam em sincronia; 1 quando
 * alguma org segue fora de sincronia (em `--dry-run`, divergência é o
 * achado; sem ele, é falha da reconciliação).
 */
import { loadEnv, migratorEnvSchema } from '@retorna/config';
import { createDatabase } from '@retorna/db';
import { reconcilePendingPurgeRegistry } from '../src/imports';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseArgs(argv: string[]): { orgs: string[]; dryRun: boolean } {
  const orgs: string[] = [];
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--org' && argv[i + 1]) orgs.push(argv[++i]!);
    else if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.info('uso: reconcile-pending-purge-orgs --org <uuid> [--org <uuid>] [--dry-run]');
      process.exit(0);
    } else {
      console.error(`argumento desconhecido: ${argv[i]}`);
      process.exit(1);
    }
  }
  return { orgs, dryRun };
}

async function main(): Promise<void> {
  const { orgs, dryRun } = parseArgs(process.argv.slice(2));
  if (orgs.length === 0) {
    console.error('uso: reconcile-pending-purge-orgs --org <uuid> [--org <uuid>] [--dry-run]');
    process.exitCode = 1;
    return;
  }
  for (const org of orgs) {
    if (!UUID_RE.test(org)) {
      console.error(`--org deve ser um UUID bem-formado: ${org}`);
      process.exitCode = 1;
      return;
    }
  }
  const env = loadEnv(migratorEnvSchema);
  const db = createDatabase(env.DATABASE_URL_MIGRATOR, 'retorna-reconcile-pending-purge-orgs');
  try {
    let allInSync = true;
    for (const organizationId of orgs) {
      const result = await reconcilePendingPurgeRegistry(db, organizationId, { dryRun });
      if (!result.inSync) allInSync = false;
      console.info(JSON.stringify(result));
    }
    if (!allInSync) process.exitCode = 1;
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
