import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@retorna/db';
import { TEST_DECLARATION_TEXT_VERSION } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  appendPart,
  createImport,
  declareImport,
  finalizeImport,
  type ImportPublisher,
  type MemberCtx,
} from '../src/imports/service';
import { processImport } from '../src/imports/consolidate';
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
const migrator = new pg.Pool({ connectionString: urls.migrator });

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
): Promise<string> {
  const { jobId } = await createImport(webDb, org.ctx, {
    kind,
    sourceName: `Fonte ${randomUUID().slice(0, 8)}`,
  });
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

    const outcome = await processImport(workerDb, {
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
    expect(await countWhere(org.orgId, 'deals')).toBe(1);
    expect(await countWhere(org.orgId, 'external_refs')).toBe(3);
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
    const first = await processImport(workerDb, {
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(first.status).toBe('completed');
    const contactsBefore = await countWhere(org.orgId, 'contacts');
    const obsBefore = await countWhere(org.orgId, 'field_observations');

    // Entrega comum pós-conclusão: o estado terminal responde sem tocar em nada.
    const again = await processImport(workerDb, {
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(again).toEqual({ status: 'already_terminal', jobStatus: 'completed' });

    // Mensagem original removida e job reapresentado como `queued` (o estado
    // que uma reentrega encontraria): a chave persistida barra a reexecução.
    await setJobStatus(org.orgId, jobId, 'queued');
    const replay = await processImport(workerDb, {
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
    const outcomes = await Promise.all([
      processImport(workerDb, payload),
      processImport(workerDb, payload),
    ]);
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
      processImport(workerDb, { importJobId: jobA, organizationId: org.orgId }),
      processImport(workerDb, { importJobId: jobB, organizationId: org.orgId }),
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
      await expect(
        processImport(workerDb, { importJobId: jobId, organizationId: org.orgId }),
      ).rejects.toThrow();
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
    const retry = await processImport(workerDb, {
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
        { isLastAttempt: true },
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

    const foreign = await processImport(workerDb, {
      importJobId: jobId,
      organizationId: orgB.orgId,
    });
    expect(foreign).toEqual({ status: 'job_not_found' });
    const ghost = await processImport(workerDb, {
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
    const outcome = await processImport(workerDb, {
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
    await processImport(workerDb, {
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
    const outcome = await processImport(workerDb, {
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
    await processImport(workerDb, { importJobId: job1, organizationId: org.orgId });

    const job2 = await queuedJob(
      org,
      contactsCsv([
        crow({ id: 'c1', nome: 'Nome Antigo', email: 'ana@exemplo.test', data: '2026-01-01' }),
      ]),
    );
    await processImport(workerDb, { importJobId: job2, organizationId: org.orgId });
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
    await processImport(workerDb, { importJobId: job3, organizationId: org.orgId });
    expect(await contactName(org.orgId)).toBe('Nome Igual');

    // Reimportar o MESMO arquivo (job novo): nenhuma observação nova.
    const obsBefore = await countWhere(org.orgId, 'field_observations');
    const job4 = await queuedJob(org, v3);
    const out4 = await processImport(workerDb, {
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
    await processImport(workerDb, {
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
    const outcome = await processImport(workerDb, {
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
    const replay = await processImport(workerDb, {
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
    const outcome = await processImport(workerDb, {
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
