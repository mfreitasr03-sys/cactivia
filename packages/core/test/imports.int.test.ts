import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, MembershipError, withMember, type Tx } from '@retorna/db';
import { PGBOSS_SCHEMA, QUEUES, TEST_DECLARATION_TEXT_VERSION } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  appendPart,
  cancelImport,
  createImport,
  declareImport,
  ensureImportEnqueued,
  finalizeImport,
  getImportStatus,
  ImportError,
  type ImportPublisher,
} from '../src/imports';
import { urls } from './env';

/**
 * Etapa 2, PR 2.5b: serviço web da importação (§12.2, §12.3, §12.9, §12.10) —
 * upload em partes, finalização, declaração, publicação idempotente no
 * pg-boss (id = importJobId) e a tabela de decisão de ensureImportEnqueued.
 */

const db = createDatabase(urls.app, 'test-core-imports');
const migrator = new pg.Client({ connectionString: urls.migrator });

const VERSIONS = [TEST_DECLARATION_TEXT_VERSION];
const COLUMN_MAP = {
  version: 1,
  fields: { name: 'nome', email: 'email' },
  columns: { nome: 'standard', email: 'standard' },
};
const CSV = Buffer.from('nome;email\nAna;ana@exemplo.test\nBeto;beto@exemplo.test\n');

let boss: PgBoss;
const publisher: ImportPublisher = {
  send: (name, data, options) => boss.send(name, data, options),
  getJobById: async (id) => {
    const { rows } = await db.execute<{ id: string; name: string; state: string; data: unknown }>(
      sql`select id, name, state, data from pgboss.job where id = ${id}`,
    );
    return rows[0];
  },
};
const failingPublisher: ImportPublisher = {
  send: async () => {
    throw new Error('fila indisponível (simulado)');
  },
  getJobById: async () => undefined,
};

/**
 * Publisher espião exclusivo dos testes de propagação de transação
 * (SLOP-06b-2): registra, a cada `getJobById`, a transação recebida e a
 * identidade observada NELA (organização do contexto, backend PID e xid).
 * Sem `tx`, registra `null` nos três — é o que torna a mutação "não passar
 * a transação" detectável pelas assertions feitas após o retorno.
 */
interface SpyGetJobCall {
  id: string;
  tx: Tx | undefined;
  organizationId: string | null;
  backendPid: number | null;
  xid: string | null;
  foundState: string | null;
}
function spyPublisher(sendImpl?: ImportPublisher['send']): {
  publisher: ImportPublisher;
  calls: SpyGetJobCall[];
  sends: string[];
} {
  const calls: SpyGetJobCall[] = [];
  const sends: string[] = [];
  const publisher: ImportPublisher = {
    send: async (name, data, options) => {
      sends.push(`${name}:${options.id}:${data.organizationId}`);
      return sendImpl ? sendImpl(name, data, options) : boss.send(name, data, options);
    },
    getJobById: async (id, tx) => {
      const executor = tx ?? db;
      let identity: { organization_id: string | null; backend_pid: number; xid: string } | null =
        null;
      if (tx) {
        const { rows } = await tx.execute<{
          organization_id: string | null;
          backend_pid: number;
          xid: string;
        }>(sql`
          select current_setting('app.organization_id', true) as organization_id,
                 pg_backend_pid() as backend_pid,
                 txid_current()::text as xid`);
        identity = rows[0] ?? null;
      }
      const { rows } = await executor.execute<{
        id: string;
        name: string;
        state: string;
        data: unknown;
      }>(sql`select id, name, state, data from pgboss.job where id = ${id}`);
      calls.push({
        id,
        tx,
        organizationId: identity?.organization_id ?? null,
        backendPid: identity?.backend_pid ?? null,
        xid: identity?.xid ?? null,
        foundState: rows[0]?.state ?? null,
      });
      return rows[0];
    },
  };
  return { publisher, calls, sends };
}

const newUser = (): AuthenticatedUser => {
  const id = randomUUID();
  return { id, email: `${id}@x.test` };
};

let orgA: string;
let orgB: string;
let ownerA: AuthenticatedUser;
let ownerB: AuthenticatedUser;
let salesA: AuthenticatedUser;

async function addMember(org: string, user: AuthenticatedUser, role: string) {
  await migrator.query('begin');
  try {
    await migrator.query(`select set_config('app.organization_id', $1, true)`, [org]);
    await migrator.query(
      `insert into app.memberships (organization_id, user_id, email, role) values ($1, $2, $3, $4)`,
      [org, user.id, user.email, role],
    );
    await migrator.query('commit');
  } catch (e) {
    await migrator.query('rollback');
    throw e;
  }
}

const ctx = (org: string, user: AuthenticatedUser) => ({ organizationId: org, userId: user.id });

async function expectImportError(p: Promise<unknown>, code: string) {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e, `esperado ImportError(${code})`).toBeInstanceOf(ImportError);
  expect((e as ImportError).code).toBe(code);
}

/** Job com upload finalizado (2 partes), pronto para declarar. */
async function finalizedJob(org: string, user: AuthenticatedUser): Promise<string> {
  const { jobId } = await createImport(db, ctx(org, user), {
    kind: 'contacts',
    sourceName: `CSV ${randomUUID()}`,
  });
  const half = Math.ceil(CSV.length / 2);
  await appendPart(db, ctx(org, user), jobId, 1, CSV.subarray(0, half));
  await appendPart(db, ctx(org, user), jobId, 2, CSV.subarray(half));
  const fin = await finalizeImport(db, ctx(org, user), jobId);
  expect(fin.fileSha256).toBe(createHash('sha256').update(CSV).digest('hex'));
  expect(fin.byteSize).toBe(CSV.length);
  expect(fin.rowCount).toBe(2);
  return jobId;
}

async function auditCount(org: string, jobId: string, action: string): Promise<number> {
  // audit_log tem RLS forçado: a leitura exige o contexto da organização.
  await migrator.query('begin');
  try {
    await migrator.query(`select set_config('app.organization_id', $1, true)`, [org]);
    const r = await migrator.query<{ n: number }>(
      `select count(*)::int as n from app.audit_log
        where organization_id = $1 and action = $2 and entity_id = $3`,
      [org, action, jobId],
    );
    await migrator.query('commit');
    return r.rows[0]!.n;
  } catch (e) {
    await migrator.query('rollback');
    throw e;
  }
}

async function bossRow(id: string) {
  const r = await migrator.query<{ name: string; state: string; data: unknown }>(
    `select name, state, data from pgboss.job where id = $1`,
    [id],
  );
  return r.rows[0];
}

beforeAll(async () => {
  await migrator.connect();
  boss = new PgBoss({
    connectionString: urls.app,
    schema: PGBOSS_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', () => undefined);
  await boss.start();

  ownerA = newUser();
  ownerB = newUser();
  salesA = newUser();
  orgA = (
    await createOrganization(
      db,
      ownerA,
      { name: 'Org A', timezone: 'America/Sao_Paulo' },
      { allowedEmails: [ownerA.email] },
    )
  ).organizationId;
  orgB = (
    await createOrganization(
      db,
      ownerB,
      { name: 'Org B', timezone: 'America/Sao_Paulo' },
      { allowedEmails: [ownerB.email] },
    )
  ).organizationId;
  await addMember(orgA, salesA, 'sales');
});

afterAll(async () => {
  await boss.stop({ graceful: true, close: true, timeout: 10_000 }).catch(() => undefined);
  await migrator.end();
  await db.$client.end();
});

describe('fluxo completo', () => {
  it('cria, sobe em partes, finaliza, declara e publica uma única mensagem', async () => {
    const jobId = await finalizedJob(orgA, ownerA);
    const result = await declareImport(
      db,
      publisher,
      ctx(orgA, ownerA),
      jobId,
      { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: COLUMN_MAP },
      VERSIONS,
    );
    expect(result.status).toBe('queued');
    expect(result.enqueue.outcome).toBe('published');

    const status = await getImportStatus(db, ctx(orgA, ownerA), jobId);
    expect(status.status).toBe('queued');
    expect(status.hasDeclaration).toBe(true);

    const msg = await bossRow(jobId);
    expect(msg?.name).toBe(QUEUES.import.name);
    expect(msg?.state).toBe('created');
    expect(msg?.data).toEqual({ importJobId: jobId, organizationId: orgA });
    expect(await auditCount(orgA, jobId, 'import.enqueued')).toBe(1);
    expect(await auditCount(orgA, jobId, 'import.declared')).toBe(1);
  });

  it('cancelamento só durante o upload', async () => {
    const { jobId } = await createImport(db, ctx(orgA, ownerA), {
      kind: 'contacts',
      sourceName: `CSV ${randomUUID()}`,
    });
    await cancelImport(db, ctx(orgA, ownerA), jobId);
    expect((await getImportStatus(db, ctx(orgA, ownerA), jobId)).status).toBe('canceled');
    await expectImportError(appendPart(db, ctx(orgA, ownerA), jobId, 1, CSV), 'invalid_state');
  });
});

describe('partes: limites, reenvio e conflito', () => {
  it('reenvio idempotente, divergente é conflito, parte e total têm limite', async () => {
    const { jobId } = await createImport(db, ctx(orgA, ownerA), {
      kind: 'contacts',
      sourceName: `CSV ${randomUUID()}`,
    });
    const part = Buffer.alloc(1024, 7);
    const first = await appendPart(db, ctx(orgA, ownerA), jobId, 1, part);
    expect(first.duplicate).toBe(false);
    const again = await appendPart(db, ctx(orgA, ownerA), jobId, 1, part);
    expect(again.duplicate).toBe(true);
    expect(again.totalBytes).toBe(1024);
    await expectImportError(
      appendPart(db, ctx(orgA, ownerA), jobId, 1, Buffer.alloc(1024, 9)),
      'part_conflict',
    );
    await expectImportError(
      appendPart(db, ctx(orgA, ownerA), jobId, 2, Buffer.alloc(4 * 1024 * 1024 + 1, 1)),
      'part_too_large',
    );
    // Partes 2–5 de 4 MiB + parte 6 de 4.193.280 bytes = 20 MiB exatos no total;
    // um byte a mais estoura o limite do arquivo.
    const big = Buffer.alloc(4 * 1024 * 1024, 3);
    for (let n = 2; n <= 5; n++) await appendPart(db, ctx(orgA, ownerA), jobId, n, big);
    await appendPart(db, ctx(orgA, ownerA), jobId, 6, Buffer.alloc(4_193_280, 4));
    await expectImportError(
      appendPart(db, ctx(orgA, ownerA), jobId, 7, Buffer.from('x')),
      'file_too_large',
    );
  });
});

describe('declaração: portões fail-closed', () => {
  it('versão fora da lista e lista vazia são recusadas; sem declaração não enfileira', async () => {
    const jobId = await finalizedJob(orgA, ownerA);
    await expectImportError(
      declareImport(
        db,
        publisher,
        ctx(orgA, ownerA),
        jobId,
        { declarationTextVersion: 'v999-inexistente', columnMap: COLUMN_MAP },
        VERSIONS,
      ),
      'declaration_version_not_approved',
    );
    await expectImportError(
      declareImport(
        db,
        publisher,
        ctx(orgA, ownerA),
        jobId,
        {
          declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version,
          columnMap: COLUMN_MAP,
        },
        [],
      ),
      'declaration_version_not_approved',
    );
    expect((await getImportStatus(db, ctx(orgA, ownerA), jobId)).status).toBe('uploading');

    // Job forçado a queued sem declaração (estado que a recuperação não pode curar):
    await withMember(db, ctx(orgA, ownerA), async (tx) => {
      await tx.execute(sql`update app.import_jobs set status = 'queued' where id = ${jobId}`);
    });
    const ensured = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), jobId);
    expect(ensured.outcome).toBe('refused_no_declaration');
    expect(await bossRow(jobId)).toBeUndefined();
  });

  it('declarar antes de finalizar é recusado', async () => {
    const { jobId } = await createImport(db, ctx(orgA, ownerA), {
      kind: 'contacts',
      sourceName: `CSV ${randomUUID()}`,
    });
    await expectImportError(
      declareImport(
        db,
        publisher,
        ctx(orgA, ownerA),
        jobId,
        { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: COLUMN_MAP },
        VERSIONS,
      ),
      'invalid_state',
    );
  });
});

describe('ensureImportEnqueued: concorrência e recuperação', () => {
  it('publicação perdida é recuperada uma única vez sob concorrência, com um único evento', async () => {
    const jobId = await finalizedJob(orgA, ownerA);
    const declared = await declareImport(
      db,
      failingPublisher,
      ctx(orgA, ownerA),
      jobId,
      { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: COLUMN_MAP },
      VERSIONS,
    );
    expect(declared.enqueue.outcome).toBe('publish_unconfirmed');
    expect(await bossRow(jobId)).toBeUndefined();

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), jobId, { recordSignal: true }),
      ),
    );
    const outcomes = results.map((r) => r.outcome);
    expect(outcomes.filter((o) => o === 'published')).toHaveLength(1);
    expect(outcomes.every((o) => o === 'published' || o === 'already_published')).toBe(true);
    const count = await migrator.query<{ n: number }>(
      `select count(*)::int as n from pgboss.job where id = $1`,
      [jobId],
    );
    expect(count.rows[0]!.n).toBe(1);
    expect(await auditCount(orgA, jobId, 'import.enqueued')).toBe(1);
  });

  it('falha de auditoria após publicar: desfecho pendente e backfill exatamente uma vez', async () => {
    const jobId = await finalizedJob(orgA, ownerA);
    await declareImport(
      db,
      failingPublisher,
      ctx(orgA, ownerA),
      jobId,
      { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: COLUMN_MAP },
      VERSIONS,
    );
    await migrator.query(`revoke insert on app.audit_log from retorna_app`);
    try {
      const r = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), jobId);
      expect(r.outcome).toBe('published_audit_pending');
      expect(await bossRow(jobId)).toBeDefined();
      expect(await auditCount(orgA, jobId, 'import.enqueued')).toBe(0);
    } finally {
      await migrator.query(`grant insert on app.audit_log to retorna_app`);
    }
    const healed = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), jobId);
    expect(healed.outcome).toBe('already_published');
    expect(await auditCount(orgA, jobId, 'import.enqueued')).toBe(1);
    await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), jobId);
    expect(await auditCount(orgA, jobId, 'import.enqueued')).toBe(1);
  });
});

describe('ensureImportEnqueued: tabela de decisão das mensagens', () => {
  async function queuedJob(): Promise<string> {
    const jobId = await finalizedJob(orgA, ownerA);
    await declareImport(
      db,
      publisher,
      ctx(orgA, ownerA),
      jobId,
      { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: COLUMN_MAP },
      VERSIONS,
    );
    return jobId;
  }
  const setState = (id: string, state: string) =>
    migrator.query(`update pgboss.job set state = $2 where id = $1`, [id, state]);

  it('failed e cancelled não republicam; completed com job queued é inconsistência', async () => {
    const failed = await queuedJob();
    await setState(failed, 'failed');
    const r1 = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), failed, {
      recordSignal: true,
    });
    expect(r1.outcome).toBe('queue_failed');
    expect((await bossRow(failed))?.state).toBe('failed');
    expect(await auditCount(orgA, failed, 'import.enqueue_failed')).toBe(1);

    const cancelled = await queuedJob();
    await setState(cancelled, 'cancelled');
    const r2 = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), cancelled);
    expect(r2.outcome).toBe('queue_cancelled');

    const inconsistent = await queuedJob();
    await setState(inconsistent, 'completed');
    const r3 = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), inconsistent, {
      recordSignal: true,
    });
    expect(r3.outcome).toBe('inconsistent_completed');
    expect(await auditCount(orgA, inconsistent, 'import.enqueue_inconsistent')).toBe(1);

    // completed + job já avançado: consistente, no-op.
    await withMember(db, ctx(orgA, ownerA), async (tx) => {
      await tx.execute(
        sql`update app.import_jobs set status = 'processing' where id = ${inconsistent}`,
      );
    });
    const r4 = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), inconsistent);
    expect(r4.outcome).toBe('already_advanced');
  });

  it('id ocupado por mensagem de outra fila é conflito de identidade, nunca sucesso', async () => {
    const jobId = await finalizedJob(orgA, ownerA);
    // Job queued sem declaração via fluxo normal não publica; aqui forçamos o
    // estado queued COM declaração registrada, mas sem mensagem nossa.
    await declareImport(
      db,
      failingPublisher,
      ctx(orgA, ownerA),
      jobId,
      { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: COLUMN_MAP },
      VERSIONS,
    );
    await boss.send(QUEUES.example.name, { outra: 'coisa' }, { id: jobId });
    const r = await ensureImportEnqueued(db, publisher, ctx(orgA, ownerA), jobId, {
      recordSignal: true,
    });
    expect(r.outcome).toBe('message_id_conflict');
    const row = await bossRow(jobId);
    expect(row?.name).toBe(QUEUES.example.name);
  });
});

describe('ensureImportEnqueued: propagação da transação ao getJobById (SLOP-06b-2)', () => {
  async function declaredJob(pub: ImportPublisher): Promise<string> {
    const jobId = await finalizedJob(orgA, ownerA);
    await declareImport(
      db,
      pub,
      ctx(orgA, ownerA),
      jobId,
      { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: COLUMN_MAP },
      VERSIONS,
    );
    return jobId;
  }
  const setState = (id: string, state: string) =>
    migrator.query(`update pgboss.job set state = $2 where id = $1`, [id, state]);

  function expectTxIdentity(calls: SpyGetJobCall[], jobId: string) {
    for (const call of calls) {
      expect(call.id).toBe(jobId);
      expect(call.tx).toBeDefined();
      expect(call.organizationId).toBe(orgA);
      expect(call.backendPid).toBeGreaterThan(0);
      expect(call.xid).not.toBeNull();
    }
  }

  it('caminho A: mensagem completed e job processing lê na transação (already_advanced)', async () => {
    const jobId = await declaredJob(publisher);
    await setState(jobId, 'completed');
    await withMember(db, ctx(orgA, ownerA), async (tx) => {
      await tx.execute(sql`update app.import_jobs set status = 'processing' where id = ${jobId}`);
    });
    const spy = spyPublisher();
    const r = await ensureImportEnqueued(db, spy.publisher, ctx(orgA, ownerA), jobId);
    expect(r.outcome).toBe('already_advanced');
    expect(r.messageState).toBe('completed');
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]!.foundState).toBe('completed');
    expectTxIdentity(spy.calls, jobId);
    expect(spy.sends).toHaveLength(0);
  });

  it('caminho B: mensagem existente com job queued lê na transação (already_published)', async () => {
    const jobId = await declaredJob(publisher);
    const spy = spyPublisher();
    const r = await ensureImportEnqueued(db, spy.publisher, ctx(orgA, ownerA), jobId);
    expect(r.outcome).toBe('already_published');
    expect(r.messageState).toBe('created');
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]!.foundState).toBe('created');
    expectTxIdentity(spy.calls, jobId);
    expect(spy.sends).toHaveLength(0);
  });

  it('caminho C: send retorna null e a releitura usa a MESMA transação', async () => {
    const jobId = await declaredJob(failingPublisher);
    expect(await bossRow(jobId)).toBeUndefined();
    // O send executa o boss.send real (a mensagem nasce) mas retorna null,
    // forçando a releitura de confirmação dentro da mesma transação.
    const spy = spyPublisher(async (name, data, options) => {
      await boss.send(name, data, options);
      return null;
    });
    const r = await ensureImportEnqueued(db, spy.publisher, ctx(orgA, ownerA), jobId);
    expect(r.outcome).toBe('already_published');
    expect(r.messageState).toBe('created');
    expect(spy.sends).toEqual([`${QUEUES.import.name}:${jobId}:${orgA}`]);
    expect(spy.calls).toHaveLength(2);
    expect(spy.calls[0]!.foundState).toBeNull();
    expect(spy.calls[1]!.foundState).toBe('created');
    expectTxIdentity(spy.calls, jobId);
    // Identidade da transação: mesmo objeto, mesmo backend e mesmo xid nas
    // duas leituras (antes e depois do send).
    expect(spy.calls[1]!.tx).toBe(spy.calls[0]!.tx);
    expect(spy.calls[1]!.backendPid).toBe(spy.calls[0]!.backendPid);
    expect(spy.calls[1]!.xid).toBe(spy.calls[0]!.xid);
  });
});

describe('finalização: classificação de erros (correção da revisão do PR #14)', () => {
  it('arquivo estruturalmente inválido marca o job como failed', async () => {
    const { jobId } = await createImport(db, ctx(orgA, ownerA), {
      kind: 'contacts',
      sourceName: `CSV ${randomUUID()}`,
    });
    await appendPart(db, ctx(orgA, ownerA), jobId, 1, Buffer.from('nome;nome\nAna;Ana\n'));
    await expectImportError(finalizeImport(db, ctx(orgA, ownerA), jobId), 'invalid_file');
    expect((await getImportStatus(db, ctx(orgA, ownerA), jobId)).status).toBe('failed');
    expect(await auditCount(orgA, jobId, 'import.failed')).toBe(1);
  });

  it('erro transitório de banco propaga e o job permanece em uploading', async () => {
    const { jobId } = await createImport(db, ctx(orgA, ownerA), {
      kind: 'contacts',
      sourceName: `CSV ${randomUUID()}`,
    });
    await appendPart(db, ctx(orgA, ownerA), jobId, 1, CSV);
    await migrator.query(`revoke select on app.import_files from retorna_app`);
    try {
      const e = await finalizeImport(db, ctx(orgA, ownerA), jobId).then(
        () => null,
        (err: unknown) => err,
      );
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(ImportError);
    } finally {
      await migrator.query(`grant select on app.import_files to retorna_app`);
    }
    expect((await getImportStatus(db, ctx(orgA, ownerA), jobId)).status).toBe('uploading');
    expect(await auditCount(orgA, jobId, 'import.failed')).toBe(0);
  });

  it('too_many_rows: finaliza sem contagem e sem falhar (limite é do worker)', async () => {
    const { jobId } = await createImport(db, ctx(orgA, ownerA), {
      kind: 'contacts',
      sourceName: `CSV ${randomUUID()}`,
    });
    const big = Buffer.from('nome;email\n' + 'a;b\n'.repeat(100_001));
    await appendPart(db, ctx(orgA, ownerA), jobId, 1, big);
    const fin = await finalizeImport(db, ctx(orgA, ownerA), jobId);
    expect(fin.rowCount).toBeNull();
    expect(fin.byteSize).toBe(big.length);
    const status = await getImportStatus(db, ctx(orgA, ownerA), jobId);
    expect(status.status).toBe('uploading');
    expect(status.rowCount).toBeNull();
    expect(status.fileSha256).toBe(fin.fileSha256);
  });
});

describe('isolamento e papéis', () => {
  it('outra organização não enxerga o job; não membro é recusado; sales não importa', async () => {
    const jobId = await finalizedJob(orgA, ownerA);
    await expectImportError(getImportStatus(db, ctx(orgB, ownerB), jobId), 'job_not_found');
    await expectImportError(
      appendPart(db, ctx(orgB, ownerB), jobId, 3, Buffer.from('x')),
      'job_not_found',
    );
    await expect(
      getImportStatus(db, { organizationId: orgA, userId: ownerB.id }, jobId),
    ).rejects.toBeInstanceOf(MembershipError);
    await expectImportError(
      createImport(db, ctx(orgA, salesA), { kind: 'contacts', sourceName: 'X' }),
      'forbidden',
    );
    await expectImportError(
      appendPart(db, ctx(orgA, salesA), jobId, 3, Buffer.from('x')),
      'forbidden',
    );
  });
});
