import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring, TEST_DECLARATION_TEXT_VERSION } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  appendPart,
  createImport,
  declareImport,
  finalizeImport,
  processImport,
  purgeExpiredImportData,
  type ImportPublisher,
  type MemberCtx,
} from '../src/imports';
import { recordAudit } from '../src/audit';
import { createSuppressionBlockSystem } from '../src/policy';
import { findErasedContactsWithoutIntent, oldestPendingPurgeIntent } from '../src/imports/purge';
import { urls } from './env';

/**
 * Etapa 2, PR 2.5d: expurgo administrativo (§12.13, critério 12 do §12.14).
 * Partes e staging saem 30 dias após a conclusão; job, declaração, origem
 * permanente, auditoria, dados canônicos e chaves de idempotência ficam.
 */

const webDb = createDatabase(urls.app, 'test-core-purge-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-core-purge-worker');
const migratorDb = createDatabase(urls.migrator, 'test-core-purge-admin');
const migrator = new pg.Pool({ connectionString: urls.migrator });

const publisher: ImportPublisher = {
  send: async () => randomUUID(),
  getJobById: async () => undefined,
};
const versions = [TEST_DECLARATION_TEXT_VERSION];

/** Keyring de teste (Etapa 2.7c-2): sem ele, processImport falha fechado. */
const TEST_RING = parseSuppressionKeyring(
  `v1:${Buffer.alloc(32, 11).toString('base64')},v2:${Buffer.alloc(32, 22).toString('base64')}`,
  'v2',
)!;

const HEADER = 'id,nome,email,fone,finalidade,base_legal,capturado_em,evidencia';
const MAP = {
  version: 1,
  fields: {
    external_id: 'id',
    full_name: 'nome',
    email: 'email',
    phone: 'fone',
    permission_purpose: 'finalidade',
    permission_legal_basis: 'base_legal',
    permission_captured_at: 'capturado_em',
    permission_evidence: 'evidencia',
  },
  columns: {
    id: 'standard',
    nome: 'standard',
    email: 'standard',
    fone: 'standard',
    finalidade: 'standard',
    base_legal: 'standard',
    capturado_em: 'standard',
    evidencia: 'standard',
  },
  options: { universeDefault: 'lead' },
} as const;

const newUser = (): AuthenticatedUser => {
  const id = randomUUID();
  return { id, email: `${id}@x.test` };
};

interface Org {
  orgId: string;
  ctx: MemberCtx;
}

async function newOrg(): Promise<Org> {
  const owner = newUser();
  const { organizationId } = await createOrganization(
    webDb,
    owner,
    { name: `Org ${randomUUID().slice(0, 8)}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [owner.email] },
  );
  return { orgId: organizationId, ctx: { organizationId, userId: owner.id } };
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

const count = (orgId: string, text: string, params: unknown[] = []) =>
  inOrg(orgId, async (q) => {
    const r = await q(`select count(*)::int as n from ${text}`, params);
    return (r.rows[0] as { n: number }).n;
  });

// Encerramento único do arquivo (os dois describes compartilham os pools).
afterAll(async () => {
  await Promise.all([
    webDb.$client.end(),
    workerDb.$client.end(),
    migratorDb.$client.end(),
    migrator.end(),
  ]);
});

async function completedJob(org: Org): Promise<string> {
  const { jobId } = await createImport(webDb, org.ctx, {
    kind: 'contacts',
    sourceName: `Fonte ${randomUUID().slice(0, 8)}`,
  });
  const csv = Buffer.from(
    `${HEADER}\nc1,Ana,ana@x.com,11999998888,commercial_reactivation,consent,2026-01-10,opt-in no site\n`,
  );
  await appendPart(webDb, org.ctx, jobId, 1, new Uint8Array(csv));
  await finalizeImport(webDb, org.ctx, jobId);
  await declareImport(
    webDb,
    publisher,
    org.ctx,
    jobId,
    { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: MAP },
    versions,
  );
  const outcome = await processImport(
    workerDb,
    { importJobId: jobId, organizationId: org.orgId },
    { keyring: TEST_RING },
  );
  expect(outcome.status).toBe('completed');
  return jobId;
}

async function ageJob(orgId: string, jobId: string, days: number): Promise<void> {
  await inOrg(orgId, async (q) => {
    await q(
      `update app.import_jobs
       set completed_at = now() - make_interval(days => $2),
           updated_at = now() - make_interval(days => $2)
       where id = $1`,
      [jobId, days],
    );
  });
}

describe('PR 2.5d — expurgo administrativo de partes e staging', () => {
  it('expurga partes e staging após 30 dias e preserva job, declaração, origem, auditoria, canônicos e chave', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    expect(await count(org.orgId, `app.import_files where import_job_id = $1`, [jobId])).toBe(1);
    expect(await count(org.orgId, `app.import_rows where import_job_id = $1`, [jobId])).toBe(1);
    expect(
      await count(org.orgId, `app.field_observations where import_row_id is not null`),
    ).toBeGreaterThan(0);

    await ageJob(org.orgId, jobId, 31);
    const { jobs, auditsRecorded } = await purgeExpiredImportData(migratorDb, org.orgId, {
      auditDb: workerDb,
    });
    expect(jobs).toEqual([{ importJobId: jobId, filesDeleted: 1, rowsDeleted: 1 }]);
    expect(auditsRecorded).toBe(1);

    expect(await count(org.orgId, `app.import_files where import_job_id = $1`, [jobId])).toBe(0);
    expect(await count(org.orgId, `app.import_rows where import_job_id = $1`, [jobId])).toBe(0);
    // Permanecem: job, declaração, contato, permissões e a chave de idempotência.
    expect(await count(org.orgId, `app.import_jobs where id = $1`, [jobId])).toBe(1);
    expect(
      await count(org.orgId, `app.import_declarations where import_job_id = $1`, [jobId]),
    ).toBe(1);
    expect(await count(org.orgId, `app.contacts`)).toBe(1);
    expect(await count(org.orgId, `app.communication_permissions`)).toBe(2);
    const key = await migrator.query<{ n: number }>(
      `select count(*)::int as n from ops.idempotency_keys where scope = 'retorna-import' and key = $1`,
      [jobId],
    );
    expect(key.rows[0]!.n).toBe(1);
    // Origem permanente preservada; import_row_id virou nulo (SET NULL).
    const obs = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select import_row_id, import_job_id, source_row_number from app.field_observations limit 1`,
      );
      return r.rows[0] as {
        import_row_id: string | null;
        import_job_id: string;
        source_row_number: number;
      };
    });
    expect(obs.import_row_id).toBeNull();
    expect(obs.import_job_id).toBe(jobId);
    expect(obs.source_row_number).toBeGreaterThanOrEqual(1);
    const perm = await inOrg(org.orgId, async (q) => {
      const r = await q(`select import_row_id from app.communication_permissions limit 1`);
      return r.rows[0] as { import_row_id: string | null };
    });
    expect(perm.import_row_id).toBeNull();
    // Auditoria do expurgo registrada uma única vez.
    expect(
      await count(
        org.orgId,
        `app.audit_log where action = 'import.data_purged' and entity_id = $1`,
        [jobId],
      ),
    ).toBe(1);

    // Reexecução: nada muda, nenhum evento novo.
    const again = await purgeExpiredImportData(migratorDb, org.orgId);
    expect(again.jobs).toEqual([]);
    expect(
      await count(
        org.orgId,
        `app.audit_log where action = 'import.data_purged' and entity_id = $1`,
        [jobId],
      ),
    ).toBe(1);
  });

  it('expurgo sem conexão de auditoria deixa o registro pendente; a próxima execução o completa', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    await ageJob(org.orgId, jobId, 31);
    // Sem auditDb: apaga, mas nenhum evento pode ser gravado (ator system é
    // exclusivo do papel do worker — política da migração 0005).
    const first = await purgeExpiredImportData(migratorDb, org.orgId);
    expect(first.jobs).toHaveLength(1);
    expect(first.auditsRecorded).toBe(0);
    expect(await count(org.orgId, `app.import_files where import_job_id = $1`, [jobId])).toBe(0);
    expect(
      await count(
        org.orgId,
        `app.audit_log where action = 'import.data_purged' and entity_id = $1`,
        [jobId],
      ),
    ).toBe(0);
    // Com auditDb: nenhum job novo é expurgado, mas o registro pendente é
    // gravado exatamente uma vez.
    const second = await purgeExpiredImportData(migratorDb, org.orgId, { auditDb: workerDb });
    expect(second.jobs).toEqual([]);
    expect(second.auditsRecorded).toBe(1);
    expect(
      await count(
        org.orgId,
        `app.audit_log where action = 'import.data_purged' and entity_id = $1`,
        [jobId],
      ),
    ).toBe(1);
  });

  it('duas execuções concorrentes registram um único evento de auditoria', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    await ageJob(org.orgId, jobId, 31);
    // Marcador criado sem auditoria; o passo 2 roda em paralelo nas duas.
    await purgeExpiredImportData(migratorDb, org.orgId);
    const [r1, r2] = await Promise.all([
      purgeExpiredImportData(migratorDb, org.orgId, { auditDb: workerDb }),
      purgeExpiredImportData(migratorDb, org.orgId, { auditDb: workerDb }),
    ]);
    expect(r1.auditsRecorded + r2.auditsRecorded).toBe(1);
    expect(
      await count(
        org.orgId,
        `app.audit_log where action = 'import.data_purged' and entity_id = $1`,
        [jobId],
      ),
    ).toBe(1);
  });

  it('job dentro do prazo é preservado integralmente', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    await ageJob(org.orgId, jobId, 29);
    const { jobs } = await purgeExpiredImportData(migratorDb, org.orgId);
    expect(jobs).toEqual([]);
    expect(await count(org.orgId, `app.import_files where import_job_id = $1`, [jobId])).toBe(1);
    expect(await count(org.orgId, `app.import_rows where import_job_id = $1`, [jobId])).toBe(1);
  });

  it('expurgo da org A não toca nos dados expirados da org B', async () => {
    const orgA = await newOrg();
    const orgB = await newOrg();
    const jobA = await completedJob(orgA);
    const jobB = await completedJob(orgB);
    await ageJob(orgA.orgId, jobA, 40);
    await ageJob(orgB.orgId, jobB, 40);
    const { jobs } = await purgeExpiredImportData(migratorDb, orgA.orgId);
    expect(jobs.map((j) => j.importJobId)).toEqual([jobA]);
    expect(await count(orgB.orgId, `app.import_files where import_job_id = $1`, [jobB])).toBe(1);
    expect(await count(orgB.orgId, `app.import_rows where import_job_id = $1`, [jobB])).toBe(1);
    const own = await purgeExpiredImportData(migratorDb, orgB.orgId);
    expect(own.jobs.map((j) => j.importJobId)).toEqual([jobB]);
  });

  it('job ainda não concluído nunca é expurgado, mesmo antigo', async () => {
    const org = await newOrg();
    const { jobId } = await createImport(webDb, org.ctx, {
      kind: 'contacts',
      sourceName: 'pendente',
    });
    await appendPart(webDb, org.ctx, jobId, 1, new Uint8Array(Buffer.from(`${HEADER}\n`)));
    await inOrg(org.orgId, async (q) => {
      await q(`update app.import_jobs set updated_at = now() - interval '60 days' where id = $1`, [
        jobId,
      ]);
    });
    const { jobs } = await purgeExpiredImportData(migratorDb, org.orgId);
    expect(jobs).toEqual([]);
    expect(await count(org.orgId, `app.import_files where import_job_id = $1`, [jobId])).toBe(1);
  });
});

describe('Etapa 2.7c-3b — G1/A1: intenção gate na conclusão + reconciliador', () => {
  async function gateIntents(orgId: string, jobId: string) {
    return inOrg(orgId, async (q) => {
      const r = await q(
        `select source, status, staging_rows_matched as "stagingRowsMatched",
                files_present as "filesPresent", inconclusive
           from app.file_purge_intents where import_job_id = $1 order by source`,
        [jobId],
      );
      return r.rows as {
        source: string;
        status: string;
        stagingRowsMatched: number;
        filesPresent: number;
        inconclusive: boolean;
      }[];
    });
  }

  async function suppressedJob(org: Org): Promise<string> {
    // Block erasure para o e-mail do CSV: a linha é suprimida na
    // consolidação (erasure_suppressed=1) e G1 deve registrar a intenção.
    await createSuppressionBlockSystem(workerDb, org.orgId, TEST_RING, {
      valueKind: 'email',
      value: 'ana@x.com',
      channel: 'all',
      purpose: 'all',
      reason: 'erasure',
      source: 'manual',
      scopeJustification: 'teste G1',
    });
    return completedJob(org);
  }

  it('G1: conclusão com supressão registra a intenção gate (mesma transação)', async () => {
    const org = await newOrg();
    const jobId = await suppressedJob(org);
    const intents = await gateIntents(org.orgId, jobId);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      source: 'gate',
      status: 'pending',
      stagingRowsMatched: 1,
      filesPresent: 1,
      inconclusive: false,
    });
    // Sem intenção `erasure` (G1 não conhece o contato) e sem marcador de F1.
    const stats = await inOrg(org.orgId, async (q) => {
      const r = await q(`select stats from app.import_jobs where id = $1`, [jobId]);
      return r.rows[0] as { stats: Record<string, unknown> };
    });
    expect(stats.stats['file_purge']).toBeUndefined();
  });

  it('G1: sem supressão, nenhuma intenção gate', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    expect(await gateIntents(org.orgId, jobId)).toHaveLength(0);
  });

  it('G1 (D2-06 2ª metade): re-consolidação não duplica a intenção gate', async () => {
    const org = await newOrg();
    const jobId = await suppressedJob(org);
    const second = await processImport(
      workerDb,
      { importJobId: jobId, organizationId: org.orgId },
      { keyring: TEST_RING },
    );
    expect(second.status).toBe('already_terminal');
    expect(await gateIntents(org.orgId, jobId)).toHaveLength(1);
  });

  it('G1 (D2-02 2ª metade): mensagem (jobA, orgB) não registra intenção nem vaza dados', async () => {
    const orgA = await newOrg();
    const orgB = await newOrg();
    const jobA = await suppressedJob(orgA);
    const out = await processImport(
      workerDb,
      { importJobId: jobA, organizationId: orgB.orgId },
      { keyring: TEST_RING },
    );
    expect(out.status).toBe('job_not_found');
    // A intenção de orgA continua sendo só a da conclusão (1); orgB não vê nada.
    expect(await gateIntents(orgA.orgId, jobA)).toHaveLength(1);
    expect(await gateIntents(orgB.orgId, jobA)).toHaveLength(0);
  });

  it('A1: reconciliador registra import.erasure_purged para job com marcador e sem evento — uma única vez', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    // Marcador de F1 sem o evento: simula a queda entre o expurgo e o passo 2.
    const marker = {
      at: new Date().toISOString(),
      filesDeleted: 1,
      rowsDeleted: 1,
      intentsCompleted: 1,
      intentsNotApplicable: 0,
    };
    await inOrg(org.orgId, async (q) => {
      await q(
        `update app.import_jobs
            set stats = coalesce(stats, '{}'::jsonb) || $2::jsonb where id = $1`,
        [jobId, JSON.stringify({ file_purge: marker })],
      );
    });
    const first = await purgeExpiredImportData(migratorDb, org.orgId, { auditDb: workerDb });
    expect(first.erasurePurgedAuditsRecorded).toBe(1);
    expect(first.auditsRecorded).toBe(0);
    const events = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select actor_type as "actorType", metadata from app.audit_log
          where action = 'import.erasure_purged' and entity_id = $1`,
        [jobId],
      );
      return r.rows as { actorType: string; metadata: Record<string, unknown> }[];
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.actorType).toBe('system');
    expect(events[0]!.metadata).toMatchObject({
      filesDeleted: 1,
      rowsDeleted: 1,
      intentsCompleted: 1,
      intentsNotApplicable: 0,
      purgedAt: marker.at,
    });
    expect(events[0]!.metadata['preserved']).toContain('import_jobs');
    // Reexecução: nenhum evento novo.
    const second = await purgeExpiredImportData(migratorDb, org.orgId, { auditDb: workerDb });
    expect(second.erasurePurgedAuditsRecorded).toBe(0);
    expect(
      await count(
        org.orgId,
        `app.audit_log where action = 'import.erasure_purged' and entity_id = $1`,
        [jobId],
      ),
    ).toBe(1);
  });

  it('A1: evento já registrado por S1 não é duplicado pelo reconciliador', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    const marker = {
      at: new Date().toISOString(),
      filesDeleted: 0,
      rowsDeleted: 0,
      intentsCompleted: 0,
      intentsNotApplicable: 1,
    };
    await inOrg(org.orgId, async (q) => {
      await q(
        `update app.import_jobs
            set stats = coalesce(stats, '{}'::jsonb) || $2::jsonb where id = $1`,
        [jobId, JSON.stringify({ file_purge: marker })],
      );
    });
    // Evento pré-existente registrado por S1 (ator user, papel app).
    await withMember(webDb, org.ctx, async (tx) => {
      await recordAudit(tx, {
        organizationId: org.orgId,
        actor: { type: 'user', id: org.ctx.userId },
        action: 'import.erasure_purged',
        entityType: 'import_job',
        entityId: jobId,
        metadata: { filesDeleted: 0, rowsDeleted: 0, intentsCompleted: 0, intentsNotApplicable: 1 },
      });
    });
    const out = await purgeExpiredImportData(migratorDb, org.orgId, { auditDb: workerDb });
    expect(out.erasurePurgedAuditsRecorded).toBe(0);
    expect(
      await count(
        org.orgId,
        `app.audit_log where action = 'import.erasure_purged' and entity_id = $1`,
        [jobId],
      ),
    ).toBe(1);
  });

  it('M7: contato apagado sem intenção aparece; com intenção, some da lista', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    const contactId = randomUUID();
    // Evento contact.erased (o migrador pode gravá-lo — política 0018;
    // exige app.user_id definido na transação).
    await inOrg(org.orgId, async (q) => {
      await q(`select set_config('app.user_id', $1, true)`, [org.ctx.userId]);
      await q(
        `insert into app.audit_log
           (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
         values ($1, 'user', $2, 'contact.erased', 'contact', $3,
                 '{"reasonCode":"titular_request","requestRef":"req-1"}'::jsonb)`,
        [org.orgId, org.ctx.userId, contactId],
      );
    });
    const before = await findErasedContactsWithoutIntent(workerDb, org.orgId);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ contactId, requestRef: 'req-1' });
    // Intenção correspondente: some da lista.
    await inOrg(org.orgId, async (q) => {
      await q(
        `insert into app.file_purge_intents
           (organization_id, import_job_id, erased_contact_id, request_ref, source, status,
            staging_rows_matched, files_present, inconclusive)
         values ($1, $2, $3, 'req-1', 'erasure', 'pending', 0, 0, false)`,
        [org.orgId, jobId, contactId],
      );
    });
    expect(await findErasedContactsWithoutIntent(workerDb, org.orgId)).toHaveLength(0);
  });

  it('idade: oldestPendingPurgeIntent conta pendentes e devolve a mais antiga', async () => {
    const org = await newOrg();
    const jobId = await completedJob(org);
    const older = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const newer = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await inOrg(org.orgId, async (q) => {
      await q(
        `insert into app.file_purge_intents
           (organization_id, import_job_id, erased_contact_id, request_ref, source, status,
            staging_rows_matched, files_present, inconclusive, created_at)
         values ($1, $2, $3, null, 'erasure', 'pending', 0, 0, false, $4),
                ($1, $2, $5, null, 'gate', 'pending', 0, 0, false, $6)`,
        [org.orgId, jobId, randomUUID(), older, randomUUID(), newer],
      );
    });
    const res = await oldestPendingPurgeIntent(workerDb, org.orgId);
    expect(res.count).toBe(2);
    expect(new Date(res.oldestCreatedAt!).toISOString()).toBe(older);
    // Outra org não vê as intenções desta.
    const orgB = await newOrg();
    expect(await oldestPendingPurgeIntent(workerDb, orgB.orgId)).toEqual({
      count: 0,
      oldestCreatedAt: null,
    });
  });
});
