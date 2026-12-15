import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@retorna/db';
import { parseSuppressionKeyring, TEST_DECLARATION_TEXT_VERSION } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  createSuppressionBlockSystem,
  eraseContact,
  publicKeyFromSeed,
  releaseSuppressionBlock,
} from '../src/policy';
import {
  appendPart,
  createImport,
  declareImport,
  finalizeImport,
  type ImportPublisher,
  type MemberCtx,
} from '../src/imports/service';
import { processImport, type ProcessImportOptions } from '../src/imports/consolidate';
import {
  dbFailingQueries,
  failFirstQueryAfterAdvisoryLocks,
  pauseFirstQueryAfterAdvisoryLocks,
} from './db-proxy';
import { urls } from './env';

/**
 * Integração do PR 2.5c (§12.14, critérios 4–9 e 14; Fase 3 da autorização):
 * efeitos reais no PostgreSQL — primeira execução, entregas concorrentes,
 * rollback e nova tentativa, redelivery após commit e após remoção da
 * mensagem, job terminal, payload inconsistente, isolamento entre
 * organizações, retenção da chave de idempotência e falha transitória.
 * O banco é o das migrations aplicadas; os papéis são os de execução.
 */
const workerUrl = process.env['DATABASE_URL_WORKER'];
if (!workerUrl) throw new Error('DATABASE_URL_WORKER ausente.');

const webDb = createDatabase(urls.app, 'test-consolidation-web');
const workerDb = createDatabase(workerUrl, 'test-consolidation-worker');
/** Pool separado para as consolidações em background (A/B2): o polling de
 * `pg_locks` identifica o backend pelo `application_name`. */
const workerDb2 = createDatabase(workerUrl, 'test-27c2-cons-bg');
const migrator = new pg.Pool({ connectionString: urls.migrator });

/** Keyring de teste (Etapa 2.7c-2): o mesmo usado por eraseContact nos
 * cenários de anti-ressurreição; sem ele, processImport falha fechado. */
const TEST_RING = parseSuppressionKeyring(
  `v1:${Buffer.alloc(32, 11).toString('base64')},v2:${Buffer.alloc(32, 22).toString('base64')}`,
  'v2',
)!;

function runImport(
  payload: { importJobId: string; organizationId: string },
  opts: ProcessImportOptions = {},
) {
  return processImport(workerDb, payload, { keyring: TEST_RING, ...opts });
}

const stubPublisher: ImportPublisher = {
  send: async () => randomUUID(),
  getJobById: async () => undefined,
};

const CONTACTS_MAP = {
  version: 1,
  fields: {
    external_id: 'id',
    full_name: 'nome',
    email: 'email',
    phone: 'telefone',
    company_name: 'empresa',
    company_document: 'cnpj',
    deal_external_id: 'negocio_id',
    deal_title: 'negocio',
    deal_amount: 'valor',
    deal_stage: 'etapa',
    updated_at: 'atualizado_em',
  },
  columns: {
    id: 'standard',
    nome: 'standard',
    email: 'standard',
    telefone: 'standard',
    empresa: 'standard',
    cnpj: 'standard',
    negocio_id: 'standard',
    negocio: 'standard',
    valor: 'standard',
    etapa: 'standard',
    atualizado_em: 'standard',
  },
  options: { universeDefault: 'lead' },
} as const;

const HEADER = 'id;nome;email;telefone;empresa;cnpj;negocio_id;negocio;valor;etapa;atualizado_em';

/** Linha de contatos por posição (12 colunas do HEADER); omitidos viram vazios. */
function crow(p: {
  id?: string;
  nome?: string;
  email?: string;
  tel?: string;
  empresa?: string;
  cnpj?: string;
  negId?: string;
  negocio?: string;
  valor?: string;
  etapa?: string;
  data?: string;
}): string {
  return [
    p.id ?? '',
    p.nome ?? '',
    p.email ?? '',
    p.tel ?? '',
    p.empresa ?? '',
    p.cnpj ?? '',
    p.negId ?? '',
    p.negocio ?? '',
    p.valor ?? '',
    p.etapa ?? '',
    p.data ?? '',
  ].join(';');
}

function contactsCsv(rows: string[]): Buffer {
  return Buffer.from([HEADER, ...rows].join('\n') + '\n');
}

const newUser = (): AuthenticatedUser => {
  const id = randomUUID();
  return { id, email: `${id}@x.test` };
};

async function newOrg() {
  const owner = newUser();
  const { organizationId } = await createOrganization(
    webDb,
    owner,
    { name: `Org ${randomUUID().slice(0, 8)}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [owner.email] },
  );
  const ctx: MemberCtx = { organizationId, userId: owner.id };
  return { owner, orgId: organizationId, ctx };
}

async function queuedJob(
  org: Awaited<ReturnType<typeof newOrg>>,
  csv: Buffer,
  kind: 'contacts' | 'activities' = 'contacts',
  columnMap: unknown = CONTACTS_MAP,
  dataSourceId?: string,
): Promise<string> {
  const { jobId } = await createImport(
    webDb,
    org.ctx,
    dataSourceId
      ? { kind, dataSourceId }
      : { kind, sourceName: `Fonte ${randomUUID().slice(0, 8)}` },
  );
  await appendPart(webDb, org.ctx, jobId, 1, new Uint8Array(csv));
  await finalizeImport(webDb, org.ctx, jobId);
  await declareImport(
    webDb,
    stubPublisher,
    org.ctx,
    jobId,
    {
      declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version,
      columnMap,
    },
    [TEST_DECLARATION_TEXT_VERSION],
  );
  return jobId;
}

async function inOrg<T>(
  orgId: string,
  fn: (q: (text: string, params?: unknown[]) => Promise<pg.QueryResult>) => Promise<T>,
): Promise<T> {
  const client = await migrator.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.organization_id', $1, true)`, [orgId]);
    const out = await fn((text, params) => client.query(text, params));
    await client.query('commit');
    return out;
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

async function countWhere(orgId: string, table: string, where = ''): Promise<number> {
  return inOrg(orgId, async (q) => {
    const r = await q(
      `select count(*)::int as n from app.${table} where organization_id = $1 ${where}`,
      [orgId],
    );
    return (r.rows[0] as { n: number }).n;
  });
}

async function jobState(orgId: string, jobId: string) {
  return inOrg(orgId, async (q) => {
    const r = await q(`select status, stats from app.import_jobs where id = $1`, [jobId]);
    return r.rows[0] as { status: string; stats: Record<string, unknown> | null };
  });
}

async function setJobStatus(orgId: string, jobId: string, status: string): Promise<void> {
  await inOrg(orgId, async (q) => {
    await q(`update app.import_jobs set status = $2, completed_at = null where id = $1`, [
      jobId,
      status,
    ]);
  });
}

async function contactName(orgId: string): Promise<string> {
  return inOrg(orgId, async (q) => {
    const r = await q(`select full_name from app.contacts`);
    return (r.rows[0] as { full_name: string }).full_name;
  });
}

beforeAll(async () => {
  await migrator.query('select 1');
});

afterAll(async () => {
  await migrator.end();
  await webDb.$client.end();
  await workerDb.$client.end();
  await workerDb2.$client.end();
});

describe('consolidação (PR 2.5c)', () => {
  it('primeira execução: efeitos canônicos, stats, auditoria e chave persistidos', async () => {
    const org = await newOrg();
    const csv = contactsCsv([
      crow({
        id: 'c1',
        nome: 'Ana',
        email: 'ana@exemplo.test',
        tel: '11999990001',
        empresa: 'Empresa Um',
        cnpj: '11222333000181',
        negId: 'd1',
        negocio: 'Negócio Um',
        valor: '1500.00',
        etapa: 'proposta',
        data: '2026-06-01',
      }),
      crow({
        id: 'c2',
        nome: 'Beto',
        email: 'beto@exemplo.test',
        tel: '11999990002',
        empresa: 'Empresa Um',
        cnpj: '11222333000181',
        data: '2026-06-01',
      }),
    ]);
    const jobId = await queuedJob(org, csv);

    const outcome = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.committed).toBe(2);
      expect(outcome.stats.pending).toBe(0);
      expect(outcome.stats.totalRows).toBe(2);
    }
    expect(await jobState(org.orgId, jobId)).toMatchObject({ status: 'completed' });
    expect(await countWhere(org.orgId, 'contacts')).toBe(2);
    expect(await countWhere(org.orgId, 'companies')).toBe(1);
    expect(await countWhere(org.orgId, 'contact_channels')).toBe(4);
    // Lista branca: negócio/valor/etapa e documento da empresa são
    // descartados na fronteira — nenhum deal nasce da importação e as
    // colunas descartadas aparecem no relatório do job (só nomes/motivo).
    expect(await countWhere(org.orgId, 'deals')).toBe(0);
    expect(await countWhere(org.orgId, 'external_refs')).toBe(2);
    if (outcome.status === 'completed') {
      expect(outcome.stats.discardedColumns.map((d) => d.column)).toEqual(
        expect.arrayContaining(['cnpj', 'negocio_id', 'negocio', 'valor', 'etapa']),
      );
    }
    expect(await countWhere(org.orgId, 'field_observations', 'and applied = true')).toBeGreaterThan(
      0,
    );
    expect(await countWhere(org.orgId, 'audit_log', `and action = 'import.completed'`)).toBe(1);
    const key = await migrator.query(
      `select result, completed_at from ops.idempotency_keys
       where scope = 'retorna-import' and key = $1`,
      [jobId],
    );
    expect(key.rows).toHaveLength(1);
    expect((key.rows[0] as { completed_at: unknown }).completed_at).not.toBeNull();
  });

  it('redelivery após o commit e após remoção da mensagem: nenhum efeito se repete', async () => {
    const org = await newOrg();
    const csv = contactsCsv([
      crow({
        id: 'c1',
        nome: 'Ana',
        email: 'ana@exemplo.test',
        tel: '11999990001',
        data: '2026-06-01',
      }),
    ]);
    const jobId = await queuedJob(org, csv);
    const first = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(first.status).toBe('completed');
    const contactsBefore = await countWhere(org.orgId, 'contacts');
    const obsBefore = await countWhere(org.orgId, 'field_observations');

    // Entrega comum pós-conclusão: o estado terminal responde sem tocar em nada.
    const again = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(again).toEqual({ status: 'already_terminal', jobStatus: 'completed' });

    // Mensagem original removida e job reapresentado como `queued` (o estado
    // que uma reentrega encontraria): a chave persistida barra a reexecução.
    await setJobStatus(org.orgId, jobId, 'queued');
    const replay = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(replay).toEqual({ status: 'duplicate' });
    expect(await countWhere(org.orgId, 'contacts')).toBe(contactsBefore);
    expect(await countWhere(org.orgId, 'field_observations')).toBe(obsBefore);
  });

  it('duas entregas concorrentes do mesmo job: uma executa, a outra é duplicata', async () => {
    const org = await newOrg();
    const csv = contactsCsv([
      crow({
        id: 'c1',
        nome: 'Ana',
        email: 'ana@exemplo.test',
        tel: '11999990001',
        data: '2026-06-01',
      }),
      crow({
        id: 'c2',
        nome: 'Beto',
        email: 'beto@exemplo.test',
        tel: '11999990002',
        data: '2026-06-01',
      }),
    ]);
    const jobId = await queuedJob(org, csv);
    const payload = { importJobId: jobId, organizationId: org.orgId };
    const outcomes = await Promise.all([runImport(payload), runImport(payload)]);
    const statuses = outcomes.map((o) => o.status).sort();
    expect(statuses[0]).toBe('completed');
    expect(['already_terminal', 'duplicate']).toContain(statuses[1]);
    expect(await countWhere(org.orgId, 'contacts')).toBe(2);
    expect(await countWhere(org.orgId, 'audit_log', `and action = 'import.completed'`)).toBe(1);
  });

  it('dois jobs concorrentes para o mesmo contato: sem duplicação nem impasse', async () => {
    const org = await newOrg();
    const jobA = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c1',
          nome: 'Ana',
          email: 'ana@exemplo.test',
          tel: '11999990001',
          data: '2026-06-01',
        }),
      ]),
    );
    const jobB = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c9',
          nome: 'Ana Silva',
          email: 'ana@exemplo.test',
          tel: '11999990009',
          data: '2026-06-02',
        }),
      ]),
    );
    const [outA, outB] = await Promise.all([
      runImport({ importJobId: jobA, organizationId: org.orgId }),
      runImport({ importJobId: jobB, organizationId: org.orgId }),
    ]);
    expect([outA.status, outB.status]).toEqual(['completed', 'completed']);
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);
  });

  it('falha transitória no meio da transação: rollback total e retry com sucesso', async () => {
    const org = await newOrg();
    const csv = contactsCsv([
      crow({
        id: 'c1',
        nome: 'Ana',
        email: 'ana@exemplo.test',
        tel: '11999990001',
        data: '2026-06-01',
      }),
    ]);
    const jobId = await queuedJob(org, csv);
    await migrator.query(`revoke insert on app.contact_channels from retorna_worker`);
    try {
      await expect(runImport({ importJobId: jobId, organizationId: org.orgId })).rejects.toThrow();
      // Nada vazou: job continua queued, linhas pending, sem contato, sem chave.
      expect(await jobState(org.orgId, jobId)).toMatchObject({ status: 'queued' });
      expect(await countWhere(org.orgId, 'contacts')).toBe(0);
      expect(await countWhere(org.orgId, 'import_rows', `and status = 'pending'`)).toBe(1);
      const key = await migrator.query(
        `select 1 from ops.idempotency_keys where scope = 'retorna-import' and key = $1`,
        [jobId],
      );
      expect(key.rows).toHaveLength(0);
    } finally {
      await migrator.query(`grant insert on app.contact_channels to retorna_worker`);
    }
    const retry = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(retry.status).toBe('completed');
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);
  });

  it('última tentativa com falha: job failed (consolidation), nunca completed, contadores com pending', async () => {
    const org = await newOrg();
    const csv = contactsCsv([
      crow({
        id: 'c1',
        nome: 'Ana',
        email: 'ana@exemplo.test',
        tel: '11999990001',
        data: '2026-06-01',
      }),
      crow({
        id: 'c2',
        nome: 'Beto',
        email: 'beto@exemplo.test',
        tel: '11999990002',
        data: '2026-06-01',
      }),
    ]);
    const jobId = await queuedJob(org, csv);
    await migrator.query(`revoke insert on app.contact_channels from retorna_worker`);
    try {
      const outcome = await processImport(
        workerDb,
        { importJobId: jobId, organizationId: org.orgId },
        { isLastAttempt: true, keyring: TEST_RING },
      );
      expect(outcome).toMatchObject({ status: 'failed', stage: 'consolidation' });
    } finally {
      await migrator.query(`grant insert on app.contact_channels to retorna_worker`);
    }
    const state = await jobState(org.orgId, jobId);
    expect(state.status).toBe('failed');
    expect(state.stats).toMatchObject({
      failure_stage: 'consolidation',
      pending: 2,
      committed: 0,
    });
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    expect(await countWhere(org.orgId, 'audit_log', `and action = 'import.failed'`)).toBe(1);
  });

  it('payload inconsistente e organização divergente: job_not_found, zero efeitos', async () => {
    const orgA = await newOrg();
    const orgB = await newOrg();
    const jobId = await queuedJob(
      orgA,
      contactsCsv([
        crow({
          id: 'c1',
          nome: 'Ana',
          email: 'ana@exemplo.test',
          tel: '11999990001',
          data: '2026-06-01',
        }),
      ]),
    );

    const foreign = await runImport({
      importJobId: jobId,
      organizationId: orgB.orgId,
    });
    expect(foreign).toEqual({ status: 'job_not_found' });
    const ghost = await runImport({
      importJobId: randomUUID(),
      organizationId: orgA.orgId,
    });
    expect(ghost).toEqual({ status: 'job_not_found' });
    expect(await countWhere(orgA.orgId, 'contacts')).toBe(0);
    expect(await countWhere(orgB.orgId, 'contacts')).toBe(0);
    expect(await jobState(orgA.orgId, jobId)).toMatchObject({ status: 'queued' });
  });

  it('job cancelado (terminal) não é processado', async () => {
    const org = await newOrg();
    const jobId = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c1',
          nome: 'Ana',
          email: 'ana@exemplo.test',
          tel: '11999990001',
          data: '2026-06-01',
        }),
      ]),
    );
    await setJobStatus(org.orgId, jobId, 'canceled');
    const outcome = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(outcome).toEqual({ status: 'already_terminal', jobStatus: 'canceled' });
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
  });

  it('D4: chaves apontando para contatos diferentes viram conflict, sem mescla', async () => {
    const org = await newOrg();
    const seedJob = await queuedJob(
      org,
      contactsCsv([
        crow({ id: 'a1', nome: 'Ana', email: 'ana@exemplo.test', data: '2026-06-01' }),
        crow({ id: 'b1', nome: 'Beto', tel: '11999990002', data: '2026-06-01' }),
      ]),
    );
    await runImport({
      importJobId: seedJob,
      organizationId: org.orgId,
    });
    expect(await countWhere(org.orgId, 'contacts')).toBe(2);

    const clashJob = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'x1',
          nome: 'Clash',
          email: 'ana@exemplo.test',
          tel: '11999990002',
          data: '2026-06-03',
        }),
      ]),
    );
    const outcome = await runImport({
      importJobId: clashJob,
      organizationId: org.orgId,
    });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.conflict).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(2);
    expect(await countWhere(org.orgId, 'import_rows', `and status = 'conflict'`)).toBe(1);
  });

  it('D5: dado mais antigo não sobrescreve; data igual sobrescreve; observação repetida é ignorada', async () => {
    const org = await newOrg();
    const job1 = await queuedJob(
      org,
      contactsCsv([
        crow({ id: 'c1', nome: 'Nome Novo', email: 'ana@exemplo.test', data: '2026-06-01' }),
      ]),
    );
    await runImport({ importJobId: job1, organizationId: org.orgId });

    const job2 = await queuedJob(
      org,
      contactsCsv([
        crow({ id: 'c1', nome: 'Nome Antigo', email: 'ana@exemplo.test', data: '2026-01-01' }),
      ]),
    );
    await runImport({ importJobId: job2, organizationId: org.orgId });
    expect(await contactName(org.orgId)).toBe('Nome Novo');
    expect(
      await countWhere(
        org.orgId,
        'field_observations',
        `and field = 'full_name' and applied = false`,
      ),
    ).toBe(1);

    const v3 = contactsCsv([
      crow({ id: 'c1', nome: 'Nome Igual', email: 'ana@exemplo.test', data: '2026-06-01' }),
    ]);
    const job3 = await queuedJob(org, v3);
    await runImport({ importJobId: job3, organizationId: org.orgId });
    expect(await contactName(org.orgId)).toBe('Nome Igual');

    // Reimportar o MESMO arquivo (job novo): nenhuma observação nova.
    const obsBefore = await countWhere(org.orgId, 'field_observations');
    const job4 = await queuedJob(org, v3);
    const out4 = await runImport({
      importJobId: job4,
      organizationId: org.orgId,
    });
    expect(out4.status).toBe('completed');
    expect(await countWhere(org.orgId, 'field_observations')).toBe(obsBefore);
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);
  });

  it('atividades: evento uma única vez; contato desconhecido vira invalid', async () => {
    const org = await newOrg();
    const contactsJob = await queuedJob(
      org,
      contactsCsv([crow({ id: 'c1', nome: 'Ana', email: 'ana@exemplo.test', data: '2026-06-01' })]),
    );
    await runImport({
      importJobId: contactsJob,
      organizationId: org.orgId,
    });

    const actMap = {
      version: 1,
      fields: {
        contact_email: 'email',
        type: 'tipo',
        occurred_at: 'data',
        summary: 'resumo',
      },
      columns: { email: 'standard', tipo: 'standard', data: 'standard', resumo: 'standard' },
    } as const;
    const actCsv = Buffer.from(
      'email;tipo;data;resumo\n' +
        'ana@exemplo.test;ligacao;2026-06-02;Primeira conversa\n' +
        'ninguem@exemplo.test;ligacao;2026-06-02;Sem contato\n',
    );
    const actJob = await queuedJob(org, actCsv, 'activities', actMap);
    const outcome = await runImport({
      importJobId: actJob,
      organizationId: org.orgId,
    });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.committed).toBe(1);
      expect(outcome.stats.invalid).toBe(1);
    }
    expect(await countWhere(org.orgId, 'timeline_events')).toBe(1);

    // Reentrega do mesmo job de atividades: nenhum evento novo.
    await setJobStatus(org.orgId, actJob, 'queued');
    const replay = await runImport({
      importJobId: actJob,
      organizationId: org.orgId,
    });
    expect(replay).toEqual({ status: 'duplicate' });
    expect(await countWhere(org.orgId, 'timeline_events')).toBe(1);
  });

  it('arquivo acima de 100 mil linhas: failed na leitura, zero efeitos canônicos', async () => {
    const org = await newOrg();
    const lines = ['id;nome;email'];
    for (let i = 1; i <= 100_001; i++) lines.push(`r${i};Nome ${i};u${i}@exemplo.test`);
    const bigMap = {
      version: 1,
      fields: { external_id: 'id', full_name: 'nome', email: 'email' },
      columns: { id: 'standard', nome: 'standard', email: 'standard' },
      options: { universeDefault: 'lead' },
    } as const;
    const jobId = await queuedJob(org, Buffer.from(lines.join('\n') + '\n'), 'contacts', bigMap);
    const outcome = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(outcome).toMatchObject({ status: 'failed', stage: 'reading' });
    const state = await jobState(org.orgId, jobId);
    expect(state.status).toBe('failed');
    expect(state.stats).toMatchObject({ failure_stage: 'reading' });
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
  }, 240_000);
});

/* ------------------------------------------------------------------ */
/* Etapa 2.7c-2 — anti-ressurreição                                     */
/* ------------------------------------------------------------------ */

// Chave de assinatura D12 dos testes deste arquivo: par gerado aqui; a
// PÚBLICA é registrada (status 'previous' — o índice de 'current' único
// pertence ao 'test-k1' de erasure.int.test.ts) imediatamente antes de cada
// exclusão, porque o beforeAll daquele arquivo apaga todas as chaves.
const TEST_SIGN_SEED = randomBytes(32);
process.env['ERASURE_SIGNING_KEY_ID'] = 'test-k1-res';
process.env['ERASURE_SIGNING_PRIVATE_KEY'] = TEST_SIGN_SEED.toString('base64');

async function ensureSigningKey(): Promise<void> {
  await migrator.query(
    `insert into ops.erasure_signing_keys (key_id, public_key, status)
     values ('test-k1-res', $1, 'previous')
     on conflict (key_id) do update set public_key = excluded.public_key, status = 'previous'`,
    [publicKeyFromSeed(TEST_SIGN_SEED)],
  );
}

/** Exclusão D12 via web (owner), com a chave de assinatura deste arquivo. */
async function eraseForTest(ctx: MemberCtx, contactId: string) {
  await ensureSigningKey();
  return eraseContact(webDb, ctx, TEST_RING, {
    contactId,
    reasonCode: 'titular_request',
  });
}

interface RowState {
  row_number: number;
  status: string;
  contact_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  errors: { level: string; code: string }[];
  raw: unknown;
  normalized: unknown | null;
}

async function rowStates(orgId: string, jobId: string): Promise<RowState[]> {
  return inOrg(orgId, async (q) => {
    const r = await q(
      `select row_number, status, contact_id, company_id, deal_id, errors, raw, normalized
       from app.import_rows where import_job_id = $1 order by row_number`,
      [jobId],
    );
    return r.rows as RowState[];
  });
}

async function canonicalCounts(orgId: string) {
  return {
    contacts: await countWhere(orgId, 'contacts'),
    companies: await countWhere(orgId, 'companies'),
    channels: await countWhere(orgId, 'contact_channels'),
    refs: await countWhere(orgId, 'external_refs'),
    observations: await countWhere(orgId, 'field_observations'),
    events: await countWhere(orgId, 'timeline_events'),
    deals: await countWhere(orgId, 'deals'),
    permissions: await countWhere(orgId, 'communication_permissions'),
  };
}

async function vigenteBlockIds(orgId: string, reason: string): Promise<string[]> {
  return inOrg(orgId, async (q) => {
    const r = await q(
      `select e.id from app.suppression_entries e
       where e.organization_id = $1 and e.reason = $2 and e.effect = 'block'
         and not exists (select 1 from app.suppression_entries s where s.supersedes_id = e.id)`,
      [orgId, reason],
    );
    return (r.rows as { id: string }[]).map((x) => x.id);
  });
}

async function jobDataSourceId(orgId: string, jobId: string): Promise<string> {
  return inOrg(orgId, async (q) => {
    const r = await q(`select data_source_id from app.import_jobs where id = $1`, [jobId]);
    return (r.rows[0] as { data_source_id: string }).data_source_id;
  });
}

const ANA_ROW = {
  id: 'c1',
  nome: 'Ana',
  email: 'ana@exemplo.test',
  tel: '11999990001',
  empresa: 'Empresa Um',
  cnpj: '11222333000181',
  negId: 'd1',
  negocio: 'Negócio Um',
  valor: '1500.00',
  etapa: 'proposta',
  data: '2026-06-01',
} as const;

/** Semeia a Ana por importação e devolve job e contactId. */
async function seedAna(org: Awaited<ReturnType<typeof newOrg>>): Promise<{
  jobId: string;
  contactId: string;
}> {
  const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
  const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
  expect(outcome.status).toBe('completed');
  const rows = await rowStates(org.orgId, jobId);
  const contactId = rows[0]?.contact_id;
  if (!contactId) throw new Error('seed sem contact_id');
  return { jobId, contactId };
}

async function advisoryLockCount(appName: string, granted: boolean): Promise<number> {
  const r = await migrator.query(
    `select count(*)::int as n from pg_locks l
     join pg_stat_activity a on a.pid = l.pid
     where l.locktype = 'advisory' and l.granted = $1 and a.application_name = $2`,
    [granted, appName],
  );
  return (r.rows[0] as { n: number }).n;
}

/** Polling de pg_locks com timeout APENAS como limite de falha (nunca como temporização). */
async function waitForLocks(
  appName: string,
  granted: boolean,
  min: number,
  what: string,
): Promise<void> {
  const until = Date.now() + 30_000;
  for (;;) {
    if ((await advisoryLockCount(appName, granted)) >= min) return;
    if (Date.now() > until) throw new Error(`Timeout esperando ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * SLOP-04d-3 (cenários 10/11): primeira tentativa aborta após adquirir
 * os advisory locks, via proxy de banco — sem hook no core. O
 * `beforeFail` comprova, por conexão independente (migrator), que o
 * backend da consolidação (`test-consolidation-worker`) detém os
 * locks da identidade (granted=true; e-mail + telefone, como no
 * cenário A) no instante da falha. A reentrega usa o banco original.
 */
async function runImportFailingAfterLocks(jobId: string, organizationId: string): Promise<void> {
  const failing = dbFailingQueries(workerDb, [
    failFirstQueryAfterAdvisoryLocks('test_fail_after_locks', async () => {
      expect(await advisoryLockCount('test-consolidation-worker', true)).toBeGreaterThanOrEqual(2);
    }),
  ]);
  await expect(
    processImport(failing.db, { importJobId: jobId, organizationId }, { keyring: TEST_RING }),
  ).rejects.toThrow('test_fail_after_locks');
  expect(failing.failures()).toBe(1);
}

describe('anti-ressurreição (Etapa 2.7c-2)', () => {
  it('1: reimportado com o mesmo telefone → erasure_suppressed, sem recriação', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    const erased = await eraseForTest(org.ctx, seed.contactId);
    expect(erased.status).toBe('erased');
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    const before = await canonicalCounts(org.orgId);

    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
      expect(outcome.stats.pending).toBe(0);
    }
    const rows = await rowStates(org.orgId, jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'erasure_suppressed',
      contact_id: null,
      company_id: null,
      deal_id: null,
      normalized: null,
    });
    expect(rows[0]!.raw).toEqual({});
    expect(rows[0]!.errors).toEqual([{ level: 'row', code: 'erasure_suppressed' }]);
    // Nenhum dado canônico novo: os contadores são os mesmos de após a exclusão
    // (empresa, negócio e ref do negócio sobrevivem a D12 por desenho — D-2/J-1).
    expect(await canonicalCounts(org.orgId)).toEqual(before);
    // Auditoria agregada: só a contagem, sem evento por linha.
    const audit = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select metadata from app.audit_log where action = 'import.completed' and entity_id = $1`,
        [jobId],
      );
      return r.rows[0] as { metadata: Record<string, unknown> } | undefined;
    });
    expect(audit?.metadata).toMatchObject({ erasure_suppressed: 1 });
    // Só um import.completed para ESTE job (o da seed é outro entity_id);
    // nenhum evento de auditoria por linha suprimida.
    const auditCount = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select count(*)::int as n from app.audit_log where action = 'import.completed' and entity_id = $1`,
        [jobId],
      );
      return (r.rows[0] as { n: number }).n;
    });
    expect(auditCount).toBe(1);
  });

  it('2: mesmo e-mail, telefone diferente → bloqueada', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    await eraseForTest(org.ctx, seed.contactId);
    const jobId = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c1',
          nome: 'Ana',
          email: 'ana@exemplo.test',
          tel: '11999990099',
          data: '2026-06-01',
        }),
      ]),
    );
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    expect(await countWhere(org.orgId, 'contact_channels')).toBe(0);
  });

  it('3: mesmo telefone, e-mail diferente → bloqueada', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    await eraseForTest(org.ctx, seed.contactId);
    const jobId = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c1',
          nome: 'Ana',
          email: 'outra@exemplo.test',
          tel: '11999990001',
          data: '2026-06-01',
        }),
      ]),
    );
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    expect(await countWhere(org.orgId, 'contact_channels')).toBe(0);
  });

  it('4: external_ref da mesma origem → bloqueada', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    const ds = await jobDataSourceId(org.orgId, seed.jobId);
    await eraseForTest(org.ctx, seed.contactId);
    const jobId = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c1',
          nome: 'Outro Nome',
          email: 'outro@exemplo.test',
          tel: '11999990099',
          data: '2026-06-01',
        }),
      ]),
      'contacts',
      CONTACTS_MAP,
      ds,
    );
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
  });

  it('5: mesmo external_ref em outra origem → committed, novo contato', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    await eraseForTest(org.ctx, seed.contactId);
    const jobId = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c1',
          nome: 'Ana Outra Origem',
          email: 'ana2@exemplo.test',
          tel: '11999990099',
          data: '2026-06-01',
        }),
      ]),
    );
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.committed).toBe(1);
      expect(outcome.stats.erasureSuppressed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);
  });

  it('6: um identificador suprimido + outro não → linha inteira bloqueada', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    await eraseForTest(org.ctx, seed.contactId);
    // Snapshot pós-exclusão: a ref do negócio da seed sobrevive a D12 (D-2/J-1).
    const before = await canonicalCounts(org.orgId);
    const jobId = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'c9',
          nome: 'Ana Nova',
          email: 'ana@exemplo.test',
          tel: '11999990099',
          data: '2026-06-01',
        }),
      ]),
    );
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    expect(await countWhere(org.orgId, 'contact_channels')).toBe(0);
    // Nenhum dado canônico novo (a ref sobrevivente é a da seed, não da reimportação).
    expect(await canonicalCounts(org.orgId)).toEqual(before);
  });

  it('7: block opt_out sem block erasure → committed', async () => {
    const org = await newOrg();
    await seedAna(org);
    await createSuppressionBlockSystem(workerDb, org.orgId, TEST_RING, {
      valueKind: 'email',
      value: 'ana@exemplo.test',
      channel: 'all',
      purpose: 'all',
      reason: 'opt_out',
      source: 'manual',
      scopeJustification: 'teste 2.7c-2 cenário 7',
    });
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') expect(outcome.stats.committed).toBe(1);
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);
  });

  it('8: block legal sem block erasure → committed', async () => {
    const org = await newOrg();
    await seedAna(org);
    await createSuppressionBlockSystem(workerDb, org.orgId, TEST_RING, {
      valueKind: 'email',
      value: 'ana@exemplo.test',
      channel: 'all',
      purpose: 'all',
      reason: 'legal',
      source: 'manual',
      scopeJustification: 'teste 2.7c-2 cenário 8',
    });
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') expect(outcome.stats.committed).toBe(1);
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);
  });

  it('9: release de erasure proibido → reimportação segue suprimida', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    const erased = await eraseForTest(org.ctx, seed.contactId);
    expect(erased.status).toBe('erased');
    const ids = await vigenteBlockIds(org.orgId, 'erasure');
    expect(ids.length).toBeGreaterThan(0);
    // Auditoria minuciosa 3.1: liberar erasure ressuscitaria o excluído.
    for (const id of ids) {
      await expect(
        releaseSuppressionBlock(webDb, org.ctx, id, 'teste 2.7c-2 cenário 9', {
          reauthenticatedAt: new Date(),
        }),
      ).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect(await vigenteBlockIds(org.orgId, 'erasure')).toHaveLength(ids.length);
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.committed).toBe(0);
      expect(outcome.stats.erasureSuppressed).toBe(1);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
  });

  it('10: retry após abort: rollback real e reentrega idempotente com gate', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    await eraseForTest(org.ctx, seed.contactId);
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    await runImportFailingAfterLocks(jobId, org.orgId);
    // Rollback real: job segue queued, linha pending, sem chave de idempotência.
    expect(await jobState(org.orgId, jobId)).toMatchObject({ status: 'queued' });
    expect(await countWhere(org.orgId, 'import_rows', `and status = 'pending'`)).toBe(1);
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    const key = await migrator.query(
      `select 1 from ops.idempotency_keys where scope = 'retorna-import' and key = $1`,
      [jobId],
    );
    expect(key.rows).toHaveLength(0);
    // Reentrega: o gate bloqueia a linha.
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
  });

  it('11: job criado antes da exclusão, consolidado depois → nada recriado', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    // Primeira tentativa aborta após os locks: linhas ficam staged (pending).
    await runImportFailingAfterLocks(jobId, org.orgId);
    expect(await countWhere(org.orgId, 'import_rows', `and status = 'pending'`)).toBe(1);
    // D12 apaga as linhas staged da identidade.
    const erased = await eraseForTest(org.ctx, seed.contactId);
    expect(erased.status).toBe('erased');
    expect(await countWhere(org.orgId, 'import_rows')).toBe(0);
    // Consolidação: re-encena do arquivo e o gate bloqueia.
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.committed).toBe(0);
      expect(outcome.stats.erasureSuppressed).toBe(1);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    // Variante: job staged DEPOIS de D12 → gate bloqueia as linhas.
    const jobAfter = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    const outcomeAfter = await runImport({ importJobId: jobAfter, organizationId: org.orgId });
    expect(outcomeAfter.status).toBe('completed');
    if (outcomeAfter.status === 'completed') {
      expect(outcomeAfter.stats.erasureSuppressed).toBe(1);
      expect(outcomeAfter.stats.committed).toBe(0);
    }
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
  });

  it('12: linha de atividade com contactRef suprimido → erasure_suppressed, nenhum evento', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    // Segundo contato vivo: prova que o gate bloqueia antes de resolveContact.
    const betoJob = await queuedJob(
      org,
      contactsCsv([
        crow({
          id: 'b1',
          nome: 'Beto',
          email: 'beto@exemplo.test',
          tel: '11999990002',
          data: '2026-06-01',
        }),
      ]),
    );
    await runImport({ importJobId: betoJob, organizationId: org.orgId });
    expect(await countWhere(org.orgId, 'contacts')).toBe(2);
    await eraseForTest(org.ctx, seed.contactId);
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);

    const actMap = {
      version: 1,
      fields: {
        contact_email: 'email',
        contact_phone: 'telefone',
        type: 'tipo',
        occurred_at: 'data',
        summary: 'resumo',
      },
      columns: {
        email: 'standard',
        telefone: 'standard',
        tipo: 'standard',
        data: 'standard',
        resumo: 'standard',
      },
    } as const;
    const actCsv = Buffer.from(
      'email;telefone;tipo;data;resumo\n' +
        'ana@exemplo.test;11999990002;ligacao;2026-06-02;Conversa com Ana\n',
    );
    const actJob = await queuedJob(org, actCsv, 'activities', actMap);
    const outcome = await runImport({ importJobId: actJob, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    const rows = await rowStates(org.orgId, actJob);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('erasure_suppressed');
    expect(await countWhere(org.orgId, 'timeline_events')).toBe(0);
  });

  it('13: falha no gate → fail-closed, rollback total, job failed na última tentativa', async () => {
    const org = await newOrg();
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    // (a) Sem keyring: processImport lança antes de qualquer persistência.
    await expect(
      processImport(workerDb, { importJobId: jobId, organizationId: org.orgId }, { keyring: null }),
    ).rejects.toThrow('keys_unavailable');
    expect(await jobState(org.orgId, jobId)).toMatchObject({ status: 'queued' });
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    // Última tentativa sem keyring → failed (consolidation).
    const failed = await processImport(
      workerDb,
      { importJobId: jobId, organizationId: org.orgId },
      { keyring: null, isLastAttempt: true },
    );
    expect(failed).toMatchObject({ status: 'failed', stage: 'consolidation' });
    const state = await jobState(org.orgId, jobId);
    expect(state.status).toBe('failed');
    expect(state.stats).toMatchObject({ failure_stage: 'consolidation' });
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
  });

  it('13b: erro de banco no gate → rollback total, retry com sucesso', async () => {
    const org = await newOrg();
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    await migrator.query(`revoke select on app.suppression_entries from retorna_worker`);
    try {
      await expect(runImport({ importJobId: jobId, organizationId: org.orgId })).rejects.toThrow();
      expect(await jobState(org.orgId, jobId)).toMatchObject({ status: 'queued' });
      expect(await countWhere(org.orgId, 'import_rows', `and status = 'pending'`)).toBe(1);
      expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    } finally {
      await migrator.query(`grant select on app.suppression_entries to retorna_worker`);
    }
    const retry = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(retry.status).toBe('completed');
    expect(await countWhere(org.orgId, 'contacts')).toBe(1);
  });

  it('14: reprocessamento idempotente após exclusão → duplicate, nada recriado', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    await eraseForTest(org.ctx, seed.contactId);
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    // Job completado reapresentado como queued: a chave persistida barra a reexecução.
    await setJobStatus(org.orgId, seed.jobId, 'queued');
    const replay = await runImport({ importJobId: seed.jobId, organizationId: org.orgId });
    expect(replay).toEqual({ status: 'duplicate' });
    expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    expect(await countWhere(org.orgId, 'audit_log', `and action = 'import.completed'`)).toBe(1);
  });

  it('A: consolidação primeiro → D12 erasure_busy, retry apaga', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    // SLOP-04d-4: consolidação em background pausada pela barreira do
    // DB proxy na primeira consulta após os advisory locks — sem
    // sleep, sem hook no core. A única causa do bloqueio de D12 é a
    // consolidação detendo os locks com a transação aberta.
    const barrier = pauseFirstQueryAfterAdvisoryLocks();
    const paused = dbFailingQueries(workerDb2, [barrier.rule]);
    const bg = processImport(
      paused.db,
      { importJobId: jobId, organizationId: org.orgId },
      { keyring: TEST_RING },
    );
    let d12: Promise<Awaited<ReturnType<typeof eraseForTest>>> | undefined;
    // Observadores no MESMO papel dos backends observados:
    // pg_stat_activity.state/xact_start só são visíveis para o
    // próprio papel (ou pg_read_all_stats) — o migrator enxerga a
    // linha, mas com state/xact_start nulos.
    const consObserver = new pg.Pool({
      connectionString: workerUrl,
      application_name: 'test-27c2-cons-observer',
    });
    const d12Observer = new pg.Pool({
      connectionString: urls.app,
      application_name: 'test-27c2-d12-observer',
    });
    try {
      // Se a consolidação terminar/rejeitar antes da barreira, falha
      // explícita em vez de aguardar o timeout do teste.
      await Promise.race([
        barrier.reached,
        bg.then(() => {
          throw new Error('consolidação terminou antes de alcançar a barreira');
        }),
      ]);
      expect(barrier.isReached()).toBe(true);

      // E1+E2: identidade completa dos locks esperados (overload
      // bigint de pg_advisory_xact_lock(hashtext(...)): classid =
      // 32 bits altos, objid = 32 bits baixos, objsubid = 1), ambos
      // granted=true, detidos pelo backend correto com transação
      // aberta e ociosa aguardando a barreira.
      const cons = await consObserver.query(
        `select l.pid, l.classid, l.objid, l.objsubid, l.granted,
                a.state, a.xact_start
           from pg_locks l
           join pg_stat_activity a on a.pid = l.pid
          where l.locktype = 'advisory'
            and a.application_name = 'test-27c2-cons-bg'
            and (l.classid, l.objid, l.objsubid) in (
              select ((hashtext('import:email:ana@exemplo.test')::bigint >> 32)
                        & 4294967295)::oid,
                     (hashtext('import:email:ana@exemplo.test')::bigint
                        & 4294967295)::oid, 1
              union all
              select ((hashtext('import:phone:+5511999990001')::bigint >> 32)
                        & 4294967295)::oid,
                     (hashtext('import:phone:+5511999990001')::bigint
                        & 4294967295)::oid, 1
            )`,
      );
      expect(cons.rows).toHaveLength(2);
      const consPid = (cons.rows[0] as { pid: number }).pid;
      for (const row of cons.rows as Array<{
        pid: number;
        granted: boolean;
        state: string;
        xact_start: Date | null;
      }>) {
        expect(row.pid).toBe(consPid);
        expect(row.granted).toBe(true);
        expect(row.state).toBe('idle in transaction');
        expect(row.xact_start).not.toBeNull();
      }

      // E3: D12 iniciado sem aguardar; o backend correto de D12
      // (aguardando advisory lock) tem o PID exato da consolidação
      // entre os bloqueadores. Polling com timeout apenas como
      // limite de falha, nunca como temporização.
      let d12Settled = false;
      d12 = eraseForTest(org.ctx, seed.contactId).finally(() => {
        d12Settled = true;
      });
      const until = Date.now() + 30_000;
      let blockers: number[] | undefined;
      for (;;) {
        const waiting = await d12Observer.query(
          `select a.pid, pg_blocking_pids(a.pid) as blockers
             from pg_stat_activity a
             join pg_locks l on l.pid = a.pid
            where a.application_name = 'test-consolidation-web'
              and l.locktype = 'advisory' and not l.granted`,
        );
        const row = (waiting.rows as Array<{ pid: number; blockers: number[] }>).find((r) =>
          r.blockers.includes(consPid),
        );
        if (row) {
          blockers = row.blockers;
          break;
        }
        if (d12Settled) throw new Error('D12 terminou sem bloquear nos locks da consolidação');
        if (Date.now() > until) throw new Error('Timeout esperando D12 bloquear na consolidação');
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(blockers).toContain(consPid);

      // E4: com a barreira ainda segurada, D12 desiste por
      // lock_timeout (erasure_busy); só então a consolidação é
      // liberada e conclui; nova tentativa de D12 apaga.
      const busy = await d12;
      expect(busy.status).toBe('erasure_busy');
      barrier.release();
      const outcome = await bg;
      expect(outcome.status).toBe('completed');
      if (outcome.status === 'completed') expect(outcome.stats.committed).toBe(1);
      const erased = await eraseForTest(org.ctx, seed.contactId);
      expect(erased.status).toBe('erased');
      expect(await countWhere(org.orgId, 'contacts')).toBe(0);
      expect(await countWhere(org.orgId, 'contact_channels')).toBe(0);
      expect(await countWhere(org.orgId, 'audit_log', `and action = 'contact.erased'`)).toBe(1);
    } finally {
      // Cleanup em qualquer caminho: libera a barreira (idempotente)
      // e drena as promises com rejeições explicitamente tratadas —
      // sem transação ou processo pendente, sem mascarar o erro
      // original do corpo do teste.
      barrier.release();
      await Promise.allSettled([bg, ...(d12 ? [d12] : [])]);
      await consObserver.end();
      await d12Observer.end();
    }
  }, 60_000);

  it('B1: D12 primeiro → consolidação bloqueia as linhas', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    const erased = await eraseForTest(org.ctx, seed.contactId);
    expect(erased.status).toBe('erased');
    const before = await canonicalCounts(org.orgId);
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    const outcome = await runImport({ importJobId: jobId, organizationId: org.orgId });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.erasureSuppressed).toBe(1);
      expect(outcome.stats.committed).toBe(0);
    }
    expect(await canonicalCounts(org.orgId)).toEqual(before);
  });

  it('B2: D12 primeiro, com contenção real de locks → consolidação aguarda e bloqueia', async () => {
    const org = await newOrg();
    const seed = await seedAna(org);
    const erased = await eraseForTest(org.ctx, seed.contactId);
    expect(erased.status).toBe('erased');
    const jobId = await queuedJob(org, contactsCsv([crow(ANA_ROW)]));
    // S1 simula uma transação D12 em voo: segura os MESMOS locks consultivos.
    const s1 = await migrator.connect();
    try {
      await s1.query('begin');
      await s1.query(`select pg_advisory_xact_lock(hashtext('import:email:ana@exemplo.test'))`);
      await s1.query(`select pg_advisory_xact_lock(hashtext('import:phone:+5511999990001'))`);
      const bg = processImport(
        workerDb2,
        { importJobId: jobId, organizationId: org.orgId },
        { keyring: TEST_RING },
      );
      // Prova via pg_locks: a consolidação está AGUARDANDO os locks (granted=false).
      await waitForLocks('test-27c2-cons-bg', false, 1, 'consolidação aguardando locks');
      await s1.query('rollback');
      const outcome = await bg;
      expect(outcome.status).toBe('completed');
      if (outcome.status === 'completed') {
        expect(outcome.stats.erasureSuppressed).toBe(1);
        expect(outcome.stats.committed).toBe(0);
      }
      expect(await countWhere(org.orgId, 'contacts')).toBe(0);
    } finally {
      await s1.query('rollback').catch(() => undefined);
      s1.release();
    }
  }, 60_000);
});
