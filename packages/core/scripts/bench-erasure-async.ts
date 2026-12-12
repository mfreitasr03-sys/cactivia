/**
 * Benchmark T12 da Etapa 2.7c-5 (especificação §2.3.6/§4): semeia volumes
 * acima do teto síncrono (25 mil, 50 mil, 100 mil e 250 mil linhas de
 * staging + negócios em volume + cadeia supersedes de permissões acima
 * do lote — regressão A-1 das auditorias da PR #29), cria a solicitação
 * pelo caminho real (`eraseContact` → `erasure_requires_async`) e executa
 * o executor fase a fase medindo duração por chamada de fase/lote.
 *
 * Critério (mesmo de D4): folga ≥ 2× — o lote mais lento deve caber em
 * metade do `statement_timeout` de fase (10 s → teto de 5 s por lote).
 * Saída: uma linha JSON por volume + resumo final; exit 1 se algum volume
 * reprovar o critério ou não completar.
 *
 * Uso: DATABASE_URL_APP/WORKER/MIGRATOR do ambiente local/teste +
 *   pnpm --filter @retorna/core bench:erasure-async [-- --volumes 25000,50000]
 *        [--batch-size 5000]
 *
 * Chave de assinatura exclusiva do benchmark (par gerado por execução,
 * pública registrada como 'bench-async-k1' e removida ao final). As orgs
 * semeadas permanecem no banco local (contatos já apagados pelo executor).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  ERASURE_ASYNC_LIMITS,
  eraseContact,
  listErasureRequests,
  processErasureRequest,
  publicKeyFromSeed,
} from '../src/policy';

const webDb = createDatabase(process.env['DATABASE_URL_APP']!, 'bench-erasure-async-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'bench-erasure-async-worker');
const migrator = new pg.Pool({ connectionString: process.env['DATABASE_URL_MIGRATOR']! });
const ring = parseSuppressionKeyring(`v1:${Buffer.alloc(32, 77).toString('base64')}`, 'v1');

const BENCH_SIGN_SEED = randomBytes(32);
process.env['ERASURE_SIGNING_KEY_ID'] = 'bench-async-k1';
process.env['ERASURE_SIGNING_PRIVATE_KEY'] = BENCH_SIGN_SEED.toString('base64');

function parseArgs(): { volumes: number[]; batchSize: number } {
  let volumes = [25_000, 50_000, 100_000, 250_000];
  let batchSize: number = ERASURE_ASYNC_LIMITS.batchSize;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') continue;
    else if (argv[i] === '--volumes' && argv[i + 1]) {
      volumes = argv[++i]!.split(',').map((v) => Number(v.trim()));
    } else if (argv[i] === '--batch-size' && argv[i + 1]) {
      batchSize = Number(argv[++i]);
    } else {
      console.error(`argumento desconhecido: ${argv[i]}`);
      process.exit(1);
    }
  }
  if (volumes.some((v) => !Number.isInteger(v) || v <= 0) || batchSize <= 0) {
    console.error('--volumes e --batch-size devem ser inteiros positivos');
    process.exit(1);
  }
  return { volumes, batchSize };
}

async function withOrg<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await migrator.connect();
  try {
    await c.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await c.query(`select set_config('app.user_id', $1, false)`, [randomUUID()]);
    return await fn(c);
  } finally {
    await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    await c.query(`select set_config('app.user_id', '', false)`).catch(() => null);
    c.release();
  }
}

interface VolumeResult {
  volume: number;
  deals: number;
  seedMs: number;
  requestMs: number;
  totalMs: number;
  phaseCalls: number;
  batches: number;
  maxBatchMs: number;
  phaseMs: Record<string, number>;
  phaseCallsByPhase: Record<string, number>;
  outcome: string;
  criterion: string;
  pass: boolean;
}

async function runVolume(volume: number, batchSize: number): Promise<VolumeResult> {
  const deals = Math.max(100, Math.floor(volume / 10));
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `bench-async-${volume}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Bench Async ${volume}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  const ctx = { organizationId: org.organizationId, userId: user.id };
  const email = `bench-${volume}@x.com`;

  const seedStart = performance.now();
  const { sourceId, jobId } = await withMember(webDb, ctx, async (tx) => {
    const src = await tx.execute<{ id: string }>(sql`
      insert into app.data_sources (organization_id, type, name, created_by)
      values (${ctx.organizationId}, 'csv', 'Bench', ${user.id}) returning id`);
    const job = await tx.execute<{ id: string }>(sql`
      insert into app.import_jobs
        (organization_id, data_source_id, kind, status, created_by, file_sha256, completed_at)
      values (${ctx.organizationId}, ${src.rows[0]!.id}, 'contacts', 'completed',
              ${user.id}, ${'b'.repeat(64)}, now())
      returning id`);
    return { sourceId: src.rows[0]!.id, jobId: job.rows[0]!.id };
  });
  void sourceId;
  const contactId = await withOrg(ctx.organizationId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, 'Pessoa Bench', 'lead') returning id`,
      [ctx.organizationId],
    );
    const cid = ct[0]!.id;
    const { rows: channels } = await c.query<{ id: string; channel: string }>(
      `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
       values ($1::uuid, $2::uuid, 'email', $3), ($1::uuid, $2::uuid, 'whatsapp', '+5511987654321')
       returning id, channel`,
      [ctx.organizationId, cid, email],
    );
    // Cadeia supersedes acima do lote no canal email (A-1): a fase
    // records precisa apagar folha→raiz sem violar a FK NO ACTION.
    const emailChannelId = channels.find((ch) => ch.channel === 'email')!.id;
    const chainLength = batchSize + 1_000;
    const chainIds = Array.from({ length: chainLength }, () => randomUUID());
    for (let start = 0; start < chainIds.length; start += 500) {
      const chunk = chainIds.slice(start, start + 500);
      const prevs = chunk.map((_, i) => (start + i === 0 ? null : chainIds[start + i - 1]!));
      await c.query(
        `insert into app.communication_permissions
           (id, organization_id, contact_channel_id, channel, purpose, legal_basis, status,
            source, evidence, captured_at, supersedes_id)
         select u.id, $1::uuid, $2::uuid, 'email', 'commercial_reactivation', 'consent',
                'granted', 'csv_import', '{"kind":"csv_row"}'::jsonb,
                '2026-01-10T10:00:00Z', u.prev
           from unnest($3::uuid[], $4::uuid[]) with ordinality as u(id, prev, ord)
          order by u.ord`,
        [ctx.organizationId, emailChannelId, chunk, prevs],
      );
    }
    await c.query(
      `insert into app.timeline_events
         (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
       select $1::uuid, $2::uuid, 'note', now(), 'csv_import', md5(g::text || $2::text), 'evento'
         from generate_series(1, 100) as g`,
      [ctx.organizationId, cid],
    );
    const { rows: co } = await c.query<{ id: string }>(
      `insert into app.companies (organization_id, name, name_normalized)
       values ($1, 'Empresa Bench', 'empresa bench') returning id`,
      [ctx.organizationId],
    );
    await c.query(
      `insert into app.deals (organization_id, contact_id, company_id, title, status, amount, currency, raw)
       select $1::uuid, $2::uuid, $3::uuid, 'Proposta', 'open', 10, 'BRL', '{"nome":"Pessoa"}'::jsonb
         from generate_series(1, $4::int) as g`,
      [ctx.organizationId, cid, co[0]!.id, Math.floor(deals / 2)],
    );
    await c.query(
      `insert into app.deals (organization_id, contact_id, title, status, amount, currency)
       select $1::uuid, $2::uuid, 'Avulso', 'open', 10, 'BRL'
         from generate_series(1, $3::int) as g`,
      [ctx.organizationId, cid, deals - Math.floor(deals / 2)],
    );
    const identity = { externalId: null, emails: [email], phones: ['+5511987654321'] };
    await c.query(
      `insert into app.import_rows
         (organization_id, import_job_id, row_number, raw, normalized, status, contact_id)
       select $1::uuid, $2::uuid, g, '{"email":"x"}'::jsonb, $3::jsonb, 'committed', $4::uuid
         from generate_series(1, $5::int) as g`,
      [ctx.organizationId, jobId, JSON.stringify({ kind: 'contacts', identity }), cid, volume],
    );
    await c.query(
      `insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
       values ($1, $2, 1, 'bytes'::bytea, 5)`,
      [ctx.organizationId, jobId],
    );
    return cid;
  });
  const seedMs = Math.round(performance.now() - seedStart);

  const requestStart = performance.now();
  const out = await eraseContact(webDb, ctx, ring, {
    contactId,
    reasonCode: 'titular_request',
  });
  const requestMs = Math.round(performance.now() - requestStart);
  if (out.status !== 'erasure_requires_async') {
    throw new Error(`volume ${volume}: esperado erasure_requires_async, veio ${out.status}`);
  }

  // Executa fase a fase (uma chamada por vez) medindo cada lote.
  const phaseMs: Record<string, number> = {};
  const phaseCallsByPhase: Record<string, number> = {};
  let maxBatchMs = 0;
  let phaseCalls = 0;
  let outcome = 'unknown';
  const totalStart = performance.now();
  for (let i = 0; i < 10_000; i++) {
    const [row] = await listErasureRequests(workerDb, ctx.organizationId, {
      includeTerminal: true,
      requestId: out.requestId,
    });
    if (!row || row.status === 'completed' || row.status === 'failed') {
      outcome = row?.status ?? 'missing';
      break;
    }
    const phase = row.phase;
    const callStart = performance.now();
    const r = await processErasureRequest(workerDb, ctx.organizationId, out.requestId, {
      keyring: ring,
      limits: { batchSize },
      maxPhaseCalls: 1,
    });
    const callMs = performance.now() - callStart;
    phaseCalls += 1;
    phaseMs[phase] = Math.round((phaseMs[phase] ?? 0) + callMs);
    phaseCallsByPhase[phase] = (phaseCallsByPhase[phase] ?? 0) + 1;
    maxBatchMs = Math.max(maxBatchMs, Math.round(callMs));
    if (r.outcome !== 'paused') {
      outcome = r.outcome;
      break;
    }
  }
  const totalMs = Math.round(performance.now() - totalStart);
  const budgetMs = ERASURE_ASYNC_LIMITS.perPhaseStatementTimeoutMs / 2;
  const pass = outcome === 'completed' && maxBatchMs <= budgetMs;
  return {
    volume,
    deals,
    seedMs,
    requestMs,
    totalMs,
    phaseCalls,
    batches: phaseCalls,
    maxBatchMs,
    phaseMs,
    phaseCallsByPhase,
    outcome,
    criterion: `maxBatchMs <= ${budgetMs} (folga >= 2x sobre statement_timeout de ${ERASURE_ASYNC_LIMITS.perPhaseStatementTimeoutMs}ms)`,
    pass,
  };
}

async function main(): Promise<void> {
  const { volumes, batchSize } = parseArgs();
  const c = await migrator.connect();
  try {
    await c.query(`delete from ops.erasure_signing_keys where key_id = 'bench-async-k1'`);
    await c.query(
      `insert into ops.erasure_signing_keys (key_id, public_key, status)
       values ('bench-async-k1', $1, 'previous')`,
      [publicKeyFromSeed(BENCH_SIGN_SEED)],
    );
  } finally {
    c.release();
  }
  const results: VolumeResult[] = [];
  try {
    for (const volume of volumes) {
      const result = await runVolume(volume, batchSize);
      results.push(result);
      console.info(JSON.stringify({ event: 'bench_erasure_async_volume', batchSize, ...result }));
    }
  } finally {
    await migrator.query(`delete from ops.erasure_signing_keys where key_id = 'bench-async-k1'`);
    await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
  }
  const pass = results.every((r) => r.pass);
  console.info(
    JSON.stringify({
      event: 'bench_erasure_async_summary',
      batchSize,
      volumes: results.map((r) => r.volume),
      maxBatchMs: Math.max(...results.map((r) => r.maxBatchMs)),
      pass,
    }),
  );
  if (!pass) process.exitCode = 1;
}

try {
  await main();
} catch (e) {
  console.error(e instanceof Error ? e.message : 'erro desconhecido');
  process.exitCode = 1;
}
