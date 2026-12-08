/**
 * Benchmark reproduzível do varredor de purge (B1/X1, BM-1 §11.8).
 *
 * Mede o custo end-to-end de `sweepPendingPurges` (descoberta de intenções
 * + F1 + evento + reconciliação) por job, em PostgreSQL 17 local, 5
 * reps/perfil, no método D4 (mesmo do bench-erasure.ts da PR #25).
 *
 * Perfis (cada repetição semeia org + job terminal + intenção `pending`
 * novos e independentes; a intenção é inserida direto, sem W1 — o que
 * simula intenções preexistentes ao varredor):
 *  - p100: 100 linhas, 1 parte de 1 KiB;
 *  - p1000: 1.000 linhas, 1 parte de 100 KiB;
 *  - p10000: 10.000 linhas, 2 partes de 512 KiB;
 *  - p100000: 100.000 linhas, 5 partes de 4 MiB (20 MiB — perfil D4
 *    completo, teto de partição e de volume do §12.6 do plano 2.7c-3b);
 *  - tick-10x10k: um tique com 10 jobs de 10.000 linhas (concorrência e
 *    comportamento nos limites — soma de 10 varreduras de org; a
 *    descoberta global do tique não está incluída, é desprezível).
 *
 * Contagens: o script NÃO presume que linhas semeadas = registros
 * afetados — compara `purgedJobs[0].filesDeleted/rowsDeleted` com o
 * esperado e registra qualquer divergência como falha da repetição.
 *
 * Limitações declaradas:
 *  - p95 com n=5 é fraco (ordem 5 de 5 = máximo); reporta-se p50/p95/máx
 *    e a série completa, para leitura honesta.
 *  - A concorrência sweep × consolidações não é exercitada aqui (o
 *    varredor não toca consolidações; a serialização por lock de linha
 *    do job já é coberta por B1-C3). O perfil tick-10x10k mede o custo
 *    agregado do tique, não contenção com outro processo.
 *  - Os perfis D4 completos de W1/S1 (típico 97 / pesado 9.035 /
 *    alto volume 19.715/19.215) NÃO são medidos aqui — BM-1 mede o
 *    DELETE de expurgo do varredor, não o D12. M-2 segue pendente.
 *
 * Uso: DATABASE_URL_* do ambiente de teste +
 * `pnpm --filter @retorna/core bench:file-purge-sweep`
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember, withTenant } from '@retorna/db';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { sweepPendingPurges } from '../src/imports';

const REPS = 5;

const appUrl = process.env['DATABASE_URL_APP']!;
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'bench-sweep-worker');
const webDb = createDatabase(appUrl, 'bench-sweep-web');
const migratorDb = createDatabase(process.env['DATABASE_URL_MIGRATOR']!, 'bench-sweep-migrator');
const migrator = new pg.Pool({ connectionString: process.env['DATABASE_URL_MIGRATOR']! });

const SEED_USER = randomUUID();
async function withOrg<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await migrator.connect();
  try {
    await c.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await c.query(`select set_config('app.user_id', $1, false)`, [SEED_USER]);
    return await fn(c);
  } finally {
    await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    await c.query(`select set_config('app.user_id', '', false)`).catch(() => null);
    c.release();
  }
}

let seq = 0;

async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `bench-sweep-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Bench Sweep ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
}

/** Job terminal + arquivos + linhas + intenção `pending` (sem W1). */
async function seedJob(
  ctx: { organizationId: string; userId: string },
  opts: { rows: number; parts: { n: number; bytes: number } },
): Promise<{ jobId: string; files: number; rows: number }> {
  const { jobId } = await withMember(webDb, ctx, async (tx) => {
    const src = await tx.execute<{ id: string }>(sql`
      insert into app.data_sources (organization_id, type, name, created_by)
      values (${ctx.organizationId}, 'csv', ${`Fonte ${randomUUID().slice(0, 8)}`}, ${ctx.userId})
      returning id`);
    const job = await tx.execute<{ id: string }>(sql`
      insert into app.import_jobs (organization_id, data_source_id, kind, status, file_sha256, created_by)
      values (${ctx.organizationId}, ${src.rows[0]!.id}, 'contacts', 'uploading',
              ${randomBytes(32).toString('hex')}, ${ctx.userId})
      returning id`);
    return { jobId: job.rows[0]!.id };
  });
  const contactId = await withOrg(ctx.organizationId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, $2, 'lead') returning id`,
      [ctx.organizationId, 'Pessoa Bench'],
    );
    return ct[0]!.id;
  });
  // Arquivos (papel app) — partes grandes via SQL, sem Buffer de 20 MB.
  await withTenant(webDb, ctx.organizationId, async (tx) => {
    for (let part = 1; part <= opts.parts.n; part++) {
      await tx.execute(sql`
        insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
        values (${ctx.organizationId}, ${jobId}, ${part},
                decode(repeat('41', ${opts.parts.bytes}), 'hex'), ${opts.parts.bytes})`);
    }
  });
  // Linhas + estado terminal (papel worker).
  await withTenant(workerDb, ctx.organizationId, async (tx) => {
    if (opts.rows > 0) {
      await tx.execute(sql`
        insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
        select ${ctx.organizationId}, ${jobId}, g, '{"nome":"Massa"}'::jsonb, '{}'::jsonb, 'committed'
          from generate_series(1, ${opts.rows}) g`);
    }
    await tx.execute(sql`
      update app.import_jobs
         set status = 'completed', completed_at = now(), updated_at = now()
       where id = ${jobId}`);
  });
  await withTenant(webDb, ctx.organizationId, (tx) =>
    tx.execute(sql`
      insert into app.file_purge_intents
        (organization_id, import_job_id, erased_contact_id, request_ref, source,
         staging_rows_matched, files_present, inconclusive)
      values (${ctx.organizationId}, ${jobId}, ${contactId}, ${`req-${randomUUID()}`},
              'erasure', 1, 1, false)`),
  );
  return { jobId, files: opts.parts.n, rows: opts.rows };
}

type ProfileSpec = { name: string; rows: number; parts: { n: number; bytes: number } };
const PROFILES: ProfileSpec[] = [
  { name: 'p100', rows: 100, parts: { n: 1, bytes: 1024 } },
  { name: 'p1000', rows: 1000, parts: { n: 1, bytes: 102400 } },
  { name: 'p10000', rows: 10000, parts: { n: 2, bytes: 524288 } },
  { name: 'p100000', rows: 100000, parts: { n: 5, bytes: 4194304 } },
];

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(0.5 * (sorted.length - 1))];
  const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
  return { p50, p95, max: sorted[sorted.length - 1]!, samples: sorted };
}

async function main() {
  const { rows: pgRows } = await migrator.query<{ version: string }>('select version() as version');
  console.info(
    JSON.stringify({
      bench: 'file-purge-sweep',
      pg: pgRows[0]!.version.split(' ').slice(0, 2).join(' '),
    }),
  );
  const summary: Record<string, unknown> = {};
  for (const profile of PROFILES) {
    const samples: number[] = [];
    for (let rep = 1; rep <= REPS; rep++) {
      const { ctx } = await makeOrg();
      const seeded = await seedJob(ctx, profile);
      const t0 = performance.now();
      const result = await sweepPendingPurges(workerDb, ctx.organizationId, {});
      const ms = performance.now() - t0;
      const purgedJob = result.purgedJobs[0];
      const ok =
        result.purged === 1 &&
        result.errors === 0 &&
        purgedJob?.filesDeleted === seeded.files &&
        purgedJob?.rowsDeleted === seeded.rows;
      console.info(
        JSON.stringify({
          profile: profile.name,
          rep,
          ms: Math.round(ms * 10) / 10,
          purged: result.purged,
          errors: result.errors,
          filesDeleted: purgedJob?.filesDeleted,
          rowsDeleted: purgedJob?.rowsDeleted,
          ok,
        }),
      );
      if (!ok) throw new Error(`repetição divergente no perfil ${profile.name} rep ${rep}`);
      samples.push(ms);
    }
    summary[profile.name] = stats(samples);
  }
  // Tique com 10 jobs de 10.000 linhas (custo agregado; teto do tique ~5 min).
  {
    const orgs: { organizationId: string; userId: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const { ctx } = await makeOrg();
      await seedJob(ctx, { rows: 10000, parts: { n: 2, bytes: 524288 } });
      orgs.push(ctx);
    }
    const t0 = performance.now();
    let purged = 0;
    for (const ctx of orgs) {
      const r = await sweepPendingPurges(workerDb, ctx.organizationId, {});
      purged += r.purged;
    }
    const ms = performance.now() - t0;
    console.info(
      JSON.stringify({
        profile: 'tick-10x10k',
        ms: Math.round(ms * 10) / 10,
        purged,
        jobs: 10,
        ok: purged === 10,
      }),
    );
    summary['tick-10x10k'] = { ms: Math.round(ms * 10) / 10, purged };
  }
  console.info(JSON.stringify({ summary }, null, 2));
  await Promise.allSettled([
    webDb.$client.end(),
    workerDb.$client.end(),
    migratorDb.$client.end(),
    migrator.end(),
  ]);
}

await main();
