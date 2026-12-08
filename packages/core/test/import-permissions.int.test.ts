import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@retorna/db';
import { parseSuppressionKeyring, TEST_DECLARATION_TEXT_VERSION } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  appendPart,
  createImport,
  declareImport,
  finalizeImport,
  processImport,
  type ImportPublisher,
  type MemberCtx,
  type ProcessImportOptions,
} from '../src/imports';
import { urls } from './env';

/**
 * Etapa 2, PR 2.5d: permissões na consolidação (§12.8) — evidência por
 * linha, atestado, obrigações I5/I8 do serviço `policy`, com efeitos reais
 * no PostgreSQL. Critério 10 do §12.14.
 */

const webDb = createDatabase(urls.app, 'test-core-permissions-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-core-permissions');
const migrator = new pg.Pool({ connectionString: urls.migrator });
const appPool = new pg.Pool({ connectionString: urls.app });
const workerPool = new pg.Pool({ connectionString: process.env['DATABASE_URL_WORKER']! });

/** Keyring de teste (Etapa 2.7c-2): sem ele, processImport falha fechado. */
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

const publisher: ImportPublisher = {
  send: async () => randomUUID(),
  getJobById: async () => undefined,
};
const versions = [TEST_DECLARATION_TEXT_VERSION];

const HEADER = 'id,nome,email,fone,finalidade,base_legal,capturado_em,evidencia';
const PERM_MAP = {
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

let seq = 0;
function uniq(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

interface Org {
  orgId: string;
  userId: string;
  ctx: MemberCtx;
}

async function newOrg(): Promise<Org> {
  const email = `${uniq('dono')}@x.test`;
  const user: AuthenticatedUser = { id: randomUUID(), email };
  const { organizationId } = await createOrganization(
    webDb,
    user,
    { name: uniq('Org'), timezone: 'America/Sao_Paulo' },
    { allowedEmails: [email] },
  );
  return { orgId: organizationId, userId: user.id, ctx: { organizationId, userId: user.id } };
}

async function inPool<T>(
  pool: pg.Pool,
  orgId: string,
  fn: (
    q: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
  ) => Promise<T>,
  userId?: string,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.organization_id', $1, true)`, [orgId]);
    if (userId) await client.query(`select set_config('app.user_id', $1, true)`, [userId]);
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

const inOrg = <T>(orgId: string, fn: Parameters<typeof inPool<T>>[2]) =>
  inPool(migrator, orgId, fn);
const inWorker = <T>(orgId: string, fn: Parameters<typeof inPool<T>>[2]) =>
  inPool(workerPool, orgId, fn);

async function countWhere(orgId: string, text: string, params: unknown[] = []): Promise<number> {
  return inOrg(orgId, async (q) => {
    const r = await q(`select count(*)::int as n from ${text}`, params);
    return (r.rows[0] as { n: number }).n;
  });
}

async function makeJob(org: Org, csv: string): Promise<string> {
  const { jobId } = await createImport(webDb, org.ctx, {
    kind: 'contacts',
    sourceName: `base-${randomUUID().slice(0, 8)}.csv`,
  });
  const bytes = Buffer.from(csv);
  await appendPart(webDb, org.ctx, jobId, 1, bytes);
  await finalizeImport(webDb, org.ctx, jobId);
  await declareImport(
    webDb,
    publisher,
    org.ctx,
    jobId,
    { declarationTextVersion: TEST_DECLARATION_TEXT_VERSION.version, columnMap: PERM_MAP },
    versions,
  );
  return jobId;
}

async function attest(
  org: Org,
  jobId: string,
  overrides: { channels?: string; rowScope?: unknown } = {},
): Promise<string> {
  const sha = await inOrg(org.orgId, async (q) => {
    const r = await q(`select file_sha256 from app.import_jobs where id = $1`, [jobId]);
    return (r.rows[0] as { file_sha256: string }).file_sha256;
  });
  const id = await inPool(
    appPool,
    org.orgId,
    async (q) => {
      const r = await q(
        `insert into app.permission_attestations
           (organization_id, import_job_id, file_sha256, row_scope, channels, purpose,
            legal_basis, source_description, evidence_refs, declaration_text_version,
            declaration_text_sha256, attested_by, attester_role, reauthenticated_at)
         values ($1, $2, $3, $4::jsonb, $5, 'commercial_reactivation', 'legitimate_interest',
                 'Base propria de clientes', '["crm-export"]'::jsonb, 'v1', $6, $7, 'owner', now())
         returning id`,
        [
          org.orgId,
          jobId,
          sha,
          JSON.stringify(overrides.rowScope ?? { type: 'all' }),
          overrides.channels ?? '{whatsapp}',
          'a'.repeat(64),
          org.userId,
        ],
      );
      return (r.rows[0] as { id: string }).id;
    },
    org.userId,
  );
  return id;
}

const EVIDENCE_ROW =
  'c1,Ana,ana@x.com,11999998888,commercial_reactivation,consent,2026-01-10,opt-in registrado no site';
const NO_EVIDENCE_ROW = 'c2,Beto,beto@x.com,11988887777,,,,';

describe('PR 2.5d — permissões na consolidação', () => {
  afterAll(async () => {
    await Promise.all([
      webDb.$client.end(),
      workerDb.$client.end(),
      migrator.end(),
      appPool.end(),
      workerPool.end(),
    ]);
  });

  it('evidência completa gera permissões nos canais da linha; sem evidência, contato entra sem permissão', async () => {
    const org = await newOrg();
    const jobId = await makeJob(org, `${HEADER}\n${EVIDENCE_ROW}\n${NO_EVIDENCE_ROW}\n`);
    const outcome = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.stats.permissions.granted).toBe(2);
      expect(outcome.stats.permissions.blockedByRevocation).toBe(0);
    }
    // Ana: email + whatsapp + phone concedidos, com origem permanente.
    const anaPerms = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select cp.channel, cp.status, cp.source, cp.source_row_number, cp.import_row_id
         from app.communication_permissions cp
         join app.contact_channels cc on cc.id = cp.contact_channel_id
         join app.contacts c on c.id = cc.contact_id
         where c.full_name = 'Ana' order by cp.channel`,
      );
      return r.rows;
    });
    expect(anaPerms.map((p) => p.channel)).toEqual(['email', 'phone']);
    for (const p of anaPerms) {
      expect(p.status).toBe('granted');
      expect(p.source).toBe('csv_import');
      expect(p.import_row_id).not.toBeNull();
    }
    // Beto: importado e analisável, sem nenhuma permissão.
    expect(
      await countWhere(
        org.orgId,
        `app.communication_permissions cp
         join app.contact_channels cc on cc.id = cp.contact_channel_id
         join app.contacts c on c.id = cc.contact_id
         where c.full_name = 'Beto'`,
      ),
    ).toBe(0);
    expect(await countWhere(org.orgId, `app.contacts where full_name = 'Beto'`)).toBe(1);
  });

  it('evidência incompleta não gera permissão, mas a linha consolida', async () => {
    const org = await newOrg();
    const jobId = await makeJob(
      org,
      `${HEADER}\nc9,Caio,caio@x.com,11977776666,commercial_reactivation,,,\n`,
    );
    const outcome = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') expect(outcome.stats.permissions.granted).toBe(0);
    expect(await countWhere(org.orgId, `app.communication_permissions`)).toBe(0);
    expect(await countWhere(org.orgId, `app.contacts`)).toBe(1);
  });

  it('atestado cobre a linha: I8 limita aos canais do atestado e o vínculo é registrado', async () => {
    const org = await newOrg();
    const jobId = await makeJob(org, `${HEADER}\n${NO_EVIDENCE_ROW}\n${EVIDENCE_ROW}\n`);
    await attest(org, jobId, { channels: '{phone}' });
    const outcome = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(outcome.status).toBe('completed');
    // Beto (sem evidência): só o canal phone, derivado do atestado.
    const beto = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select cp.channel, cp.attestation_id from app.communication_permissions cp
         join app.contact_channels cc on cc.id = cp.contact_channel_id
         join app.contacts c on c.id = cc.contact_id where c.full_name = 'Beto'`,
      );
      return r.rows;
    });
    expect(beto).toHaveLength(1);
    expect(beto[0]!.channel).toBe('phone');
    expect(beto[0]!.attestation_id).not.toBeNull();
    // Ana (com evidência): email sem vínculo (fora da lista do atestado —
    // I8), phone com vínculo.
    const ana = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select cp.channel, cp.attestation_id from app.communication_permissions cp
         join app.contact_channels cc on cc.id = cp.contact_channel_id
         join app.contacts c on c.id = cc.contact_id where c.full_name = 'Ana'`,
      );
      return r.rows;
    });
    const byChannel = Object.fromEntries(ana.map((p) => [p.channel, p.attestation_id]));
    expect(byChannel['email']).toBeNull();
    expect(byChannel['phone']).not.toBeNull();
  });

  it('I5: evidência anterior à revogação é recusada; evidência posterior concede sucedendo a revogação', async () => {
    const org = await newOrg();
    // Contato pré-existente com permissão de e-mail REVOGADA em 2026-02-01.
    const revokedId = await inWorker(org.orgId, async (q) => {
      const c = await q(
        `insert into app.contacts (organization_id, full_name, universe, raw)
         values ($1, 'Duda', 'lead', '{}'::jsonb) returning id`,
        [org.orgId],
      );
      const contactId = (c.rows[0] as { id: string }).id;
      const ch = await q(
        `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
         values ($1, $2, 'email', 'duda@x.com') returning id`,
        [org.orgId, contactId],
      );
      const channelId = (ch.rows[0] as { id: string }).id;
      const p = await q(
        `insert into app.communication_permissions
           (organization_id, contact_channel_id, channel, purpose, status, source,
            revocation_source, captured_at, evidence)
         values ($1, $2, 'email', 'commercial_reactivation', 'revoked', 'manual',
                 'opt_out', '2026-02-01T00:00:00Z', '{}'::jsonb) returning id`,
        [org.orgId, channelId],
      );
      return (p.rows[0] as { id: string }).id;
    });

    // Importação 1: evidência de 2026-01-10 (anterior à revogação) → e-mail
    // bloqueado por I5; phone (sem revogação) concedido.
    const job1 = await makeJob(
      org,
      `${HEADER}\nc1,Duda,duda@x.com,11966665555,commercial_reactivation,consent,2026-01-10,opt-in antigo\n`,
    );
    const out1 = await runImport({ importJobId: job1, organizationId: org.orgId });
    expect(out1.status).toBe('completed');
    if (out1.status === 'completed') {
      expect(out1.stats.permissions.blockedByRevocation).toBe(1);
      expect(out1.stats.permissions.granted).toBe(1);
      expect(out1.stats.limitations).toContain('permission_blocked_by_revocation');
    }
    expect(
      await countWhere(
        org.orgId,
        `app.communication_permissions where channel = 'email' and status = 'granted'`,
      ),
    ).toBe(0);

    // Importação 2: evidência de 2026-03-01 (posterior) → concede, como
    // sucessora do registro revogado.
    const job2 = await makeJob(
      org,
      `${HEADER}\nc1,Duda,duda@x.com,11966665555,commercial_reactivation,consent,2026-03-01,novo opt-in\n`,
    );
    const out2 = await runImport({ importJobId: job2, organizationId: org.orgId });
    expect(out2.status).toBe('completed');
    const grant = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select supersedes_id from app.communication_permissions
         where channel = 'email' and status = 'granted'`,
      );
      return r.rows;
    });
    expect(grant).toHaveLength(1);
    expect(grant[0]!.supersedes_id).toBe(revokedId);
  });

  it('reimportação do mesmo arquivo não duplica permissões', async () => {
    const org = await newOrg();
    const csv = `${HEADER}\n${EVIDENCE_ROW}\n`;
    const job1 = await makeJob(org, csv);
    await runImport({ importJobId: job1, organizationId: org.orgId });
    const job2 = await makeJob(org, csv);
    const out2 = await runImport({ importJobId: job2, organizationId: org.orgId });
    expect(out2.status).toBe('completed');
    if (out2.status === 'completed') {
      expect(out2.stats.permissions.granted).toBe(0);
      expect(out2.stats.permissions.alreadyReflected).toBe(2);
    }
    expect(await countWhere(org.orgId, `app.communication_permissions`)).toBe(2);
  });

  it('atestados sobrepostos: o mais antigo prevalece deterministicamente', async () => {
    const org = await newOrg();
    const jobId = await makeJob(org, `${HEADER}\n${NO_EVIDENCE_ROW}\n`);
    // Mais antigo: canal phone. Mais novo: canal email. Ambos cobrem tudo.
    // A política de inserção exige attested_at = now(): a ordem temporal
    // vem da sequência real das inserções (transações distintas).
    const olderId = await attest(org, jobId, { channels: '{phone}' });
    await new Promise((r) => setTimeout(r, 5));
    const newerId = await attest(org, jobId, { channels: '{email}' });
    expect(newerId).not.toBe(olderId);
    const outcome = await runImport({
      importJobId: jobId,
      organizationId: org.orgId,
    });
    expect(outcome.status).toBe('completed');
    const perms = await inOrg(org.orgId, async (q) => {
      const r = await q(
        `select channel, attestation_id from app.communication_permissions order by channel`,
      );
      return r.rows;
    });
    // Só o canal do atestado mais antigo, vinculado a ele.
    expect(perms).toHaveLength(1);
    expect(perms[0]!.channel).toBe('phone');
    expect(perms[0]!.attestation_id).toBe(olderId);
  });

  it('organização divergente não processa nem concede', async () => {
    const orgA = await newOrg();
    const orgB = await newOrg();
    const jobB = await makeJob(orgB, `${HEADER}\n${EVIDENCE_ROW}\n`);
    const outcome = await runImport({
      importJobId: jobB,
      organizationId: orgA.orgId,
    });
    expect(outcome.status).toBe('job_not_found');
    expect(await countWhere(orgB.orgId, `app.communication_permissions`)).toBe(0);
    expect(await countWhere(orgB.orgId, `app.contacts`)).toBe(0);
  });
});
