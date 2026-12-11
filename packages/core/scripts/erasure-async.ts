/**
 * Executor manual de exclusão assíncrona (Etapa 2.7c-5, §2.5/§3 — análogo
 * ao X1 do varredor): backstop do operador e único caminho para recolocar
 * uma solicitação `failed` em `pending` (D-9).
 *
 * Uso:
 *   pnpm --filter @retorna/core erasure:async -- --org <uuid>
 *       [--request <uuid>] [--limit 100] [--dry-run]
 *   pnpm --filter @retorna/core erasure:async -- --org <uuid>
 *       --request <uuid> --requeue-failed [--dry-run]
 *
 * Exatamente uma organização por invocação (`--org` explícito, fail-closed
 * antes de qualquer efeito). `--dry-run` lista as solicitações ativas (ou
 * a `failed` alvo) sem executar fase nem transição. Sem `--request`,
 * processa as ativas da org até `--limit`; com `--request`, só aquela.
 * Conexão worker + keyring de supressão (o mesmo do worker). Resumo em
 * stdout como uma linha JSON, sem PII.
 */
import { loadEnv, parseSuppressionKeyring, workerEnvSchema } from '@retorna/config';
import { createDatabase } from '@retorna/db';
import {
  ERASURE_ASYNC_LIMITS,
  listErasureRequests,
  processErasureRequest,
  requeueFailedErasureRequest,
} from '../src/policy';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface Args {
  orgs: string[];
  request?: string;
  limit?: number;
  dryRun: boolean;
  requeueFailed: boolean;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const orgs: string[] = [];
  let request: string | undefined;
  let limit: number | undefined;
  let dryRun = false;
  let requeueFailed = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') continue;
    else if (argv[i] === '--org' && argv[i + 1]) orgs.push(argv[++i]!);
    else if (argv[i] === '--request' && argv[i + 1]) request = argv[++i];
    else if (argv[i] === '--limit' && argv[i + 1]) limit = Number(argv[++i]);
    else if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--requeue-failed') requeueFailed = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.info(
        'uso: erasure-async --org <uuid> [--request <uuid>] [--limit 100] [--dry-run]\n' +
          '     erasure-async --org <uuid> --request <uuid> --requeue-failed [--dry-run]',
      );
      process.exit(0);
    } else {
      fail(`argumento desconhecido: ${argv[i]}`);
    }
  }
  return { orgs, request, limit, dryRun, requeueFailed };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.orgs.length !== 1) {
    fail('uso: erasure-async --org <uuid> (exatamente uma organização por invocação)');
  }
  const organizationId = args.orgs[0]!;
  if (!UUID_RE.test(organizationId)) fail('--org deve ser um UUID bem-formado');
  if (args.request !== undefined && !UUID_RE.test(args.request)) {
    fail('--request deve ser um UUID bem-formado');
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit <= 0)) {
    fail('--limit deve ser um inteiro positivo');
  }
  if (args.requeueFailed && args.request === undefined) {
    fail('--requeue-failed exige --request <uuid>');
  }
  const limit = args.limit ?? ERASURE_ASYNC_LIMITS.maxRequestsPerTick;

  const env = loadEnv(workerEnvSchema);
  const keyring = parseSuppressionKeyring(
    env.SUPPRESSION_HMAC_KEYS,
    env.SUPPRESSION_HMAC_CURRENT_VERSION,
  );
  if (!keyring) fail('keyring de supressão ausente ou inválido (SUPPRESSION_HMAC_KEYS)');
  const db = createDatabase(env.DATABASE_URL_WORKER, 'retorna-erasure-async-cli');
  try {
    if (args.requeueFailed) {
      const [target] = await listErasureRequests(db, organizationId, {
        includeTerminal: true,
        requestId: args.request,
      });
      if (!target) fail('solicitação não encontrada nesta organização');
      if (args.dryRun) {
        console.info(
          JSON.stringify({
            executor: 'manual',
            organizationId,
            requestId: target.id,
            status: target.status,
            phase: target.phase,
            lastError: target.lastError,
            requeued: false,
            dryRun: true,
          }),
        );
        return;
      }
      const outcome = await requeueFailedErasureRequest(db, organizationId, args.request!);
      console.info(
        JSON.stringify({
          executor: 'manual',
          organizationId,
          requestId: args.request,
          outcome,
          requeued: outcome === 'requeued',
          dryRun: false,
        }),
      );
      if (outcome !== 'requeued') process.exitCode = 1;
      return;
    }

    const requests = await listErasureRequests(db, organizationId, {
      limit,
      requestId: args.request,
    });
    if (args.dryRun) {
      for (const r of requests) {
        console.info(
          JSON.stringify({
            requestId: r.id,
            contactId: r.contactId,
            status: r.status,
            phase: r.phase,
            attempts: r.attempts,
            lastError: r.lastError,
            createdAt: r.createdAt,
          }),
        );
      }
      console.info(
        JSON.stringify({
          executor: 'manual',
          organizationId,
          requestsAttempted: requests.length,
          completed: 0,
          failed: 0,
          refused: 0,
          errors: 0,
          dryRun: true,
        }),
      );
      return;
    }
    const totals = { completed: 0, failed: 0, refused: 0, errors: 0, closingDivergences: 0 };
    for (const r of requests) {
      const result = await processErasureRequest(db, organizationId, r.id, {
        keyring,
        executor: 'manual',
      });
      if (result.outcome === 'completed') totals.completed += 1;
      else if (result.outcome === 'failed') totals.failed += 1;
      else if (result.outcome === 'refused') totals.refused += 1;
      else if (result.outcome === 'error') totals.errors += 1;
      else if (result.outcome === 'closing_divergence') totals.closingDivergences += 1;
    }
    console.info(
      JSON.stringify({
        executor: 'manual',
        organizationId,
        requestsAttempted: requests.length,
        ...totals,
        dryRun: false,
      }),
    );
    if (totals.errors > 0) process.exitCode = 1;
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
