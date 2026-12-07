import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@retorna/db';
import { parseSuppressionKeyring, TEST_DECLARATION_TEXT_VERSION } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  appendPart,
  cancelImport,
  createImport,
  declareImport,
  finalizeImport,
  getImportDiagnostics,
  listImportProblemRows,
  processImport,
  ImportError,
  type ImportPublisher,
  type MemberCtx,
  type ProcessImportOptions,
} from '../src/imports';
import { urls } from './env';

/**
 * Etapa 2, PR 2.6b: diagnóstico A10. O resumo vem das estatísticas
 * persistidas (§12.12) e a qualidade dos problemas por linha — os testes
 * conferem os totais contra a contagem real das linhas persistidas.
 */

const webDb = createDatabase(urls.app, 'test-core-diag-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-core-diag-worker');
const migrator = new pg.Pool({ connectionString: urls.migrator });

/** Keyring de teste (Etapa 2.7c-2): sem ele, processImport falha fechado. */
const TEST_RING = parseSuppressionKeyring(
  `v1:${Buffer.alloc(32, 11).toString('base64')},v2:${Buffer.alloc(32, 22).toString('base64')}`,
  'v2',
)!;

function consolidateJob(
  payload: { importJobId: string; organizationId: string },
  opts: ProcessImportOptions = {},
) {
  return processImport(workerDb, payload, { keyring: TEST_RING, ...opts });
}

const publisher: ImportPublisher = {
  send: async () => randomUUID(),
  getJobById: async () => undefined,
};
const versions = [TEST_DECLARATION_TEXT_VERSION];

const HEADER = 'id,nome,email,fone';
const MAP = {
  version: 1,
  fields: { external_id: 'id', full_name: 'nome', email: 'email', phone: 'fone' },
  columns: { id: 'standard', nome: 'standard', email: 'standard', fone: 'standard' },
  options: { universeDefault: 'lead' },
} as const;

let seq = 0;
async function makeOrg(): Promise<{ ctx: MemberCtx; user: AuthenticatedUser }> {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `diag-${seq}-${randomUUID()}@example.com`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Diag ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { ctx: { organizationId: org.organizationId, userId: user.id }, user };
}

async function runImport(ctx: MemberCtx, csv: string): Promise<string> {
  const { jobId } = await createImport(webDb, ctx, {
    kind: 'contacts',
    sourceName: `base-${randomUUID()}.csv`,
  });
  const bytes = new TextEncoder().encode(csv);
  await appendPart(webDb, ctx, jobId, 1, bytes);
  await finalizeImport(webDb, ctx, jobId);
  await declareImport(
    webDb,
    publisher,
    ctx,
    jobId,
    { declarationTextVersion: versions[0]!.version, columnMap: MAP },
    versions,
  );
  const outcome = await consolidateJob({
    importJobId: jobId,
    organizationId: ctx.organizationId,
  });
  expect(outcome.status).toBe('completed');
  return jobId;
}

async function rowCountsByStatus(orgId: string, jobId: string): Promise<Record<string, number>> {
  const client = await migrator.connect();
  try {
    await client.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    const { rows } = await client.query<{ status: string; n: number }>(
      `select status, count(*)::int as n from app.import_rows where import_job_id = $1 group by status`,
      [jobId],
    );
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  } finally {
    await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    client.release();
  }
}

afterAll(async () => {
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

describe('diagnóstico A10 (PR 2.6b)', () => {
  it('concluída com problemas: totais conferem com as linhas persistidas e motivos agregados', async () => {
    const { ctx } = await makeOrg();
    const csv = [
      HEADER,
      'e1,Ana,ana@x.com,5511987650001',
      'e2,Beto,email-invalido,5511987650002',
      ',Sem Identidade,,',
      'e4,Quatro,quatro@x.com,5511987650004',
    ].join('\n');
    const jobId = await runImport(ctx, csv);

    const diag = await getImportDiagnostics(webDb, ctx, jobId);
    expect(diag.status).toBe('completed');
    expect(diag.stats).not.toBeNull();
    const counts = await rowCountsByStatus(ctx.organizationId, jobId);
    // Consistência: cada contador do resumo é a contagem real das linhas.
    expect(diag.stats!.totalRows).toBe(4);
    expect(diag.stats!.committed).toBe(counts['committed'] ?? 0);
    expect(diag.stats!.invalid).toBe(counts['invalid'] ?? 0);
    expect(diag.stats!.pending).toBe(0);
    // Pendentes nunca contam como rejeitados: rejeitados = invalid + conflict.
    const rejected = diag.stats!.invalid + diag.stats!.conflict;
    expect(rejected).toBe(1); // só a linha sem identificação

    const byCode = Object.fromEntries(diag.issues.map((i) => [i.code, i.count]));
    expect(byCode['invalid_email']).toBe(1);
    expect(byCode['identity_missing']).toBe(1);

    const problems = await listImportProblemRows(webDb, ctx, jobId, { pageSize: 100 });
    expect(problems.total).toBeGreaterThanOrEqual(2);
    const invalidRow = problems.rows.find((r) => r.status === 'invalid');
    expect(invalidRow?.issues.map((i) => i.code)).toContain('identity_missing');
    // Nenhum dado pessoal bruto é exposto no detalhamento.
    expect(JSON.stringify(problems)).not.toContain('ana@x.com');
    expect(JSON.stringify(problems)).not.toContain('5511987650001');
  });

  it('paginação do detalhamento', async () => {
    const { ctx } = await makeOrg();
    const lines = [HEADER];
    for (let i = 1; i <= 5; i++) lines.push(`,Sem Id ${i},,`);
    const jobId = await runImport(ctx, lines.join('\n'));
    const page1 = await listImportProblemRows(webDb, ctx, jobId, { page: 1, pageSize: 2 });
    const page3 = await listImportProblemRows(webDb, ctx, jobId, { page: 3, pageSize: 2 });
    expect(page1.total).toBe(5);
    expect(page1.rows).toHaveLength(2);
    expect(page3.rows).toHaveLength(1);
    expect(page1.rows[0]!.rowNumber).toBeLessThan(page3.rows[0]!.rowNumber);
  });

  it('em andamento: sem estatísticas e sem diagnóstico final', async () => {
    const { ctx } = await makeOrg();
    const { jobId } = await createImport(webDb, ctx, {
      kind: 'contacts',
      sourceName: 'pendente.csv',
    });
    const diag = await getImportDiagnostics(webDb, ctx, jobId);
    expect(diag.status).toBe('uploading');
    expect(diag.stats).toBeNull();
    expect(diag.issues).toEqual([]);
  });

  it('falha: etapa da falha exposta sem detalhe interno', async () => {
    const { ctx } = await makeOrg();
    const { jobId } = await createImport(webDb, ctx, {
      kind: 'contacts',
      sourceName: 'falha.csv',
    });
    const client = await migrator.connect();
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      await client.query(
        `update app.import_jobs set status = 'failed', completed_at = now(),
           stats = $2::jsonb where id = $1`,
        [
          jobId,
          JSON.stringify({
            totalRows: 10,
            committed: 0,
            invalid: 0,
            conflict: 0,
            duplicateInFile: 0,
            skipped: 0,
            pending: 10,
            fileSha256: null,
            byteSize: null,
            limitations: [],
            permissions: { granted: 0, alreadyReflected: 0, blockedByRevocation: 0 },
            failure_stage: 'reading',
            reason: 'Error',
          }),
        ],
      );
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
    const diag = await getImportDiagnostics(webDb, ctx, jobId);
    expect(diag.status).toBe('failed');
    expect(diag.failureStage).toBe('reading');
    expect(JSON.stringify(diag)).not.toContain('"reason"');
  });

  it('cancelada: estado real, sem estatísticas finais', async () => {
    const { ctx } = await makeOrg();
    const { jobId } = await createImport(webDb, ctx, {
      kind: 'contacts',
      sourceName: 'cancelada.csv',
    });
    await cancelImport(webDb, ctx, jobId);
    const diag = await getImportDiagnostics(webDb, ctx, jobId);
    expect(diag.status).toBe('canceled');
    expect(diag.stats).toBeNull();
  });

  it('detalhe expurgado: resumo permanece e a tela sabe que o detalhe expirou', async () => {
    const { ctx } = await makeOrg();
    const jobId = await runImport(ctx, [HEADER, 'e1,Ana,ana@x.com,5511987650001'].join('\n'));
    const client = await migrator.connect();
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      await client.query(`delete from app.import_rows where import_job_id = $1`, [jobId]);
      await client.query(
        `update app.import_jobs set stats = stats || '{"purged":{"at":"2026-12-01T00:00:00Z","filesDeleted":1,"rowsDeleted":1,"retentionDays":30}}'::jsonb where id = $1`,
        [jobId],
      );
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
    const diag = await getImportDiagnostics(webDb, ctx, jobId);
    expect(diag.detailPurged).toBe(true);
    expect(diag.stats!.committed).toBe(1);
    const problems = await listImportProblemRows(webDb, ctx, jobId, {});
    expect(problems.total).toBe(0);
  });

  it('isolamento: outra organização não acessa o diagnóstico nem o detalhamento', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const jobId = await runImport(a.ctx, [HEADER, 'e1,Ana,ana@x.com,5511987650001'].join('\n'));
    await expect(getImportDiagnostics(webDb, b.ctx, jobId)).rejects.toBeInstanceOf(ImportError);
    await expect(listImportProblemRows(webDb, b.ctx, jobId, {})).rejects.toBeInstanceOf(
      ImportError,
    );
  });
});

describe('diagnóstico A10: processamento e erros (ajustes PR #18)', () => {
  it('job em processamento com linhas já gravadas: o dado existe, mas o estado é processing', async () => {
    const { ctx } = await makeOrg();
    const { jobId } = await createImport(webDb, ctx, {
      kind: 'contacts',
      sourceName: 'processando.csv',
    });
    const client = await migrator.connect();
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      // processing exige o arquivo finalizado (check import_jobs_sha_after_upload).
      await client.query(
        `update app.import_jobs set status = 'processing',
           file_sha256 = '${'a'.repeat(64)}', byte_size = 128, row_count = 1
         where id = $1`,
        [jobId],
      );
      await client.query(
        `insert into app.import_rows (organization_id, import_job_id, row_number, raw, status, errors)
         values ($1, $2, 1, '{"nome":"X"}'::jsonb, 'pending',
                 '[{"level":"field","code":"invalid_email","field":"email"}]'::jsonb)`,
        [ctx.organizationId, jobId],
      );
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
    const diag = await getImportDiagnostics(webDb, ctx, jobId);
    // O serviço devolve o que está persistido; quem decide NÃO apresentar
    // como diagnóstico final é a tela, a partir do estado 'processing'.
    expect(diag.status).toBe('processing');
    expect(diag.stats).toBeNull();
    expect(diag.issues).toEqual([{ code: 'invalid_email', field: 'email', count: 1 }]);
  });

  it('job inexistente: ImportError com código job_not_found', async () => {
    const { ctx } = await makeOrg();
    await expect(getImportDiagnostics(webDb, ctx, randomUUID())).rejects.toMatchObject({
      name: 'ImportError',
      code: 'job_not_found',
    });
  });

  it('erro inesperado de banco não é convertido em job_not_found', async () => {
    const { ctx } = await makeOrg();
    const brokenDb = createDatabase(
      'postgres://retorna_app:x@127.0.0.1:1/none',
      'test-core-diag-broken',
    );
    try {
      const err = await getImportDiagnostics(brokenDb, ctx, randomUUID()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ImportError);
    } finally {
      await brokenDb.$client.end().catch(() => null);
    }
  });
});
