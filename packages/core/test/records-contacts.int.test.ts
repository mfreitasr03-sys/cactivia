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
} from '../src/imports';
import { getContactDetail, listContacts, RecordsError } from '../src/records';
import { urls } from './env';

/**
 * Etapa 2, PR 2.6c: consulta de contatos importados. Cenários montados pela
 * pipeline real de importação (2.5) e por sementes diretas onde a pipeline
 * não produz o estado (revogação, expiração, contato sem canais).
 */

const webDb = createDatabase(urls.app, 'test-core-contacts-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-core-contacts-worker');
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

let seq = 0;
async function makeOrg(): Promise<{ ctx: MemberCtx }> {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `contacts-${seq}-${randomUUID()}@example.com`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Contatos ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { ctx: { organizationId: org.organizationId, userId: user.id } };
}

async function runImport(ctx: MemberCtx, csv: string): Promise<string> {
  const { jobId } = await createImport(webDb, ctx, {
    kind: 'contacts',
    sourceName: `contatos-${randomUUID()}.csv`,
  });
  await appendPart(webDb, ctx, jobId, 1, new TextEncoder().encode(csv));
  await finalizeImport(webDb, ctx, jobId);
  await declareImport(
    webDb,
    publisher,
    ctx,
    jobId,
    { declarationTextVersion: versions[0]!.version, columnMap: MAP },
    versions,
  );
  const outcome = await processImport(
    workerDb,
    {
      importJobId: jobId,
      organizationId: ctx.organizationId,
    },
    { keyring: TEST_RING },
  );
  expect(outcome.status).toBe('completed');
  return jobId;
}

async function withOrgSql<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await migrator.connect();
  try {
    await client.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    return await fn(client);
  } finally {
    await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    client.release();
  }
}

const EVIDENCE = 'commercial_reactivation,consent,2026-01-10T10:00:00Z,https://exemplo.test/termo';

afterAll(async () => {
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

describe('contatos importados (PR 2.6c)', () => {
  it('lista paginada com ordem determinística e filtro por universo', async () => {
    const { ctx } = await makeOrg();
    const csv = [
      HEADER,
      `c1,Um,um@x.com,5511900000001,${EVIDENCE}`,
      `c2,Dois,dois@x.com,5511900000002,${EVIDENCE}`,
      `c3,Tres,tres@x.com,5511900000003,${EVIDENCE}`,
    ].join('\n');
    await runImport(ctx, csv);
    const p1 = await listContacts(webDb, ctx, { page: 1, pageSize: 2 });
    const p2 = await listContacts(webDb, ctx, { page: 2, pageSize: 2 });
    expect(p1.total).toBe(3);
    expect(p1.contacts).toHaveLength(2);
    expect(p2.contacts).toHaveLength(1);
    const again = await listContacts(webDb, ctx, { page: 1, pageSize: 2 });
    expect(again.contacts.map((c) => c.contactId)).toEqual(p1.contacts.map((c) => c.contactId));
    const all = [...p1.contacts, ...p2.contacts];
    expect(new Set(all.map((c) => c.contactId)).size).toBe(3);
    expect(all[0]!.channels.length).toBeGreaterThan(0);
    expect(all[0]!.latestOrigin).not.toBeNull();
    const customers = await listContacts(webDb, ctx, { universe: 'customer' });
    expect(customers.total).toBe(0);
    // O serviço nunca carrega o campo raw.
    expect(JSON.stringify(p1)).not.toContain('"raw"');
  });

  it('detalhe com permissão vigente: base legal, captura e origem', async () => {
    const { ctx } = await makeOrg();
    await runImport(ctx, [HEADER, `g1,Gabi,gabi@x.com,5511900000010,${EVIDENCE}`].join('\n'));
    const list = await listContacts(webDb, ctx, {});
    const detail = await getContactDetail(webDb, ctx, list.contacts[0]!.contactId);
    expect(detail.fullName).toBe('Gabi');
    const emailPerm = detail.permissions.find((p) => p.channel === 'email');
    expect(emailPerm?.status).toBe('granted');
    expect(emailPerm?.legalBasis).toBe('consent');
    expect(emailPerm?.capturedAt).toContain('2026-01-10');
    expect(detail.origins).toHaveLength(1);
    expect(detail.externalRefs.map((r) => r.externalId)).toContain('g1');
    expect(JSON.stringify(detail)).not.toContain('"raw"');
  });

  it('canal sem evidência: canais existem e nenhuma permissão é registrada', async () => {
    const { ctx } = await makeOrg();
    await runImport(ctx, [HEADER, 's1,Sem Evidencia,sem@x.com,5511900000020,,,,'].join('\n'));
    const list = await listContacts(webDb, ctx, {});
    const detail = await getContactDetail(webDb, ctx, list.contacts[0]!.contactId);
    expect(detail.channels.length).toBeGreaterThan(0);
    expect(detail.permissions).toEqual([]);
    expect(detail.channels[0]!.value).toBe('sem@x.com');
  });

  it('contato sem canais, permissão revogada e permissão expirada', async () => {
    const { ctx } = await makeOrg();
    const orgId = ctx.organizationId;
    const contactIds = await withOrgSql(orgId, async (c) => {
      const ids: Record<string, string> = {};
      const ins = async (name: string) => {
        const { rows } = await c.query<{ id: string }>(
          `insert into app.contacts (organization_id, full_name, universe)
           values ($1, $2, 'lead') returning id`,
          [orgId, name],
        );
        return rows[0]!.id;
      };
      ids.semCanal = await ins('Sem Canal');
      ids.revogado = await ins('Revogado');
      ids.expirado = await ins('Expirado');
      const channel = async (contactId: string, value: string) => {
        const { rows } = await c.query<{ id: string }>(
          `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
           values ($1, $2, 'email', $3) returning id`,
          [orgId, contactId, value],
        );
        return rows[0]!.id;
      };
      const chRev = await channel(ids.revogado!, 'revogado@x.com');
      const chExp = await channel(ids.expirado!, 'expirado@x.com');
      const perm = async (
        channelId: string,
        status: string,
        extra: { expiresAt?: string; supersedesId?: string; capturedAt?: string } = {},
      ) => {
        const { rows } = await c.query<{ id: string }>(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
              source, evidence, captured_at, expires_at, supersedes_id, revocation_source)
           values ($1, $2, 'email', 'commercial_reactivation', 'consent', $3, 'csv_import',
                   '{"kind":"csv_row"}'::jsonb, $6, $4, $5,
                   case when $3 = 'revoked' then 'subscriber_request' end) returning id`,
          [
            orgId,
            channelId,
            status,
            extra.expiresAt ?? null,
            extra.supersedesId ?? null,
            extra.capturedAt ?? '2026-01-10T10:00:00Z',
          ],
        );
        return rows[0]!.id;
      };
      const rootRev = await perm(chRev, 'granted');
      await perm(chRev, 'revoked', { supersedesId: rootRev });
      await perm(chExp, 'granted', {
        capturedAt: '2019-06-01T10:00:00Z',
        expiresAt: '2020-01-01T00:00:00Z',
      });
      return ids;
    });

    const semCanal = await getContactDetail(webDb, ctx, contactIds.semCanal!);
    expect(semCanal.channels).toEqual([]);
    expect(semCanal.permissions).toEqual([]);

    const revogado = await getContactDetail(webDb, ctx, contactIds.revogado!);
    expect(revogado.permissions).toHaveLength(1);
    expect(revogado.permissions[0]!.status).toBe('revoked');

    const expirado = await getContactDetail(webDb, ctx, contactIds.expirado!);
    expect(expirado.permissions[0]!.status).toBe('granted');
    expect(expirado.permissions[0]!.expiresAt).toContain('2020-01-01');
  });

  it('origem preservada após o expurgo do staging', async () => {
    const { ctx } = await makeOrg();
    const jobId = await runImport(
      ctx,
      [HEADER, `o1,Origem,origem@x.com,5511900000030,${EVIDENCE}`].join('\n'),
    );
    const list = await listContacts(webDb, ctx, {});
    const contactId = list.contacts[0]!.contactId;
    await withOrgSql(ctx.organizationId, async (c) => {
      await c.query(`delete from app.import_rows where import_job_id = $1`, [jobId]);
    });
    const detail = await getContactDetail(webDb, ctx, contactId);
    expect(detail.origins).toHaveLength(1);
    expect(detail.origins[0]!.jobId).toBe(jobId);
    expect(detail.externalRefs).toHaveLength(1);
  });

  it('dois destinos do mesmo tipo: permissão fica no destino certo, sem mistura de finalidades', async () => {
    const { ctx } = await makeOrg();
    const orgId = ctx.organizationId;
    const seeded = await withOrgSql(orgId, async (c) => {
      const { rows: contactRows } = await c.query<{ id: string }>(
        `insert into app.contacts (organization_id, full_name, universe)
         values ($1, 'Dois Destinos', 'lead') returning id`,
        [orgId],
      );
      const contactId = contactRows[0]!.id;
      const channel = async (value: string) => {
        const { rows } = await c.query<{ id: string }>(
          `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
           values ($1, $2, 'email', $3) returning id`,
          [orgId, contactId, value],
        );
        return rows[0]!.id;
      };
      const first = await channel('primeiro@x.com');
      const second = await channel('segundo@x.com');
      const grant = async (channelId: string, purpose: string) => {
        await c.query(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
              source, evidence, captured_at)
           values ($1, $2, 'email', $3, 'consent', 'granted', 'csv_import',
                   '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
          [orgId, channelId, purpose],
        );
      };
      await grant(first, 'commercial_reactivation');
      return { contactId, first, second, grant };
    });

    // Fase 1: só o primeiro destino tem permissão; o segundo é "sem evidência".
    const phase1 = await getContactDetail(webDb, ctx, seeded.contactId);
    expect(phase1.channels.map((ch) => ch.id).sort()).toEqual([seeded.first, seeded.second].sort());
    expect(phase1.permissions).toHaveLength(1);
    expect(phase1.permissions[0]!.contactChannelId).toBe(seeded.first);
    expect(phase1.permissions[0]!.purpose).toBe('commercial_reactivation');
    expect(phase1.permissions.filter((p) => p.contactChannelId === seeded.second)).toEqual([]);

    // Fase 2: o segundo destino ganha outra finalidade — nada se mistura.
    await withOrgSql(orgId, async () => {
      await seeded.grant(seeded.second, 'service_followup');
    });
    const phase2 = await getContactDetail(webDb, ctx, seeded.contactId);
    expect(phase2.permissions).toHaveLength(2);
    const byChannel = new Map(phase2.permissions.map((p) => [p.contactChannelId, p.purpose]));
    expect(byChannel.get(seeded.first)).toBe('commercial_reactivation');
    expect(byChannel.get(seeded.second)).toBe('service_followup');
  });

  it('busca por nome e por empresa, sem resultado e com isolamento (F2)', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    await withOrgSql(a.ctx.organizationId, async (c) => {
      const { rows: company } = await c.query<{ id: string }>(
        `insert into app.companies (organization_id, name, name_normalized)
         values ($1, 'Padaria Central', 'padaria central') returning id`,
        [a.ctx.organizationId],
      );
      await c.query(
        `insert into app.contacts (organization_id, full_name, universe, company_id)
         values ($1, 'Ana Silva', 'lead', $2), ($1, 'Bruno Costa', 'customer', null)`,
        [a.ctx.organizationId, company[0]!.id],
      );
    });
    await withOrgSql(b.ctx.organizationId, async (c) => {
      await c.query(
        `insert into app.contacts (organization_id, full_name, universe)
         values ($1, 'Ana Silva', 'lead')`,
        [b.ctx.organizationId],
      );
    });

    const byName = await listContacts(webDb, a.ctx, { query: 'ana sil' });
    expect(byName.total).toBe(1);
    expect(byName.contacts[0]!.fullName).toBe('Ana Silva');

    const byCompany = await listContacts(webDb, a.ctx, { query: 'PADARIA' });
    expect(byCompany.total).toBe(1);
    expect(byCompany.contacts[0]!.companyName).toBe('Padaria Central');

    const none = await listContacts(webDb, a.ctx, { query: 'inexistente' });
    expect(none.total).toBe(0);
    expect(none.contacts).toEqual([]);

    // Curinga do usuário é texto, não padrão: '%' não casa tudo.
    const wildcard = await listContacts(webDb, a.ctx, { query: '%' });
    expect(wildcard.total).toBe(0);

    // Busca combinada com universo e contagem coerente.
    const leadOnly = await listContacts(webDb, a.ctx, { query: 'a', universe: 'lead' });
    expect(leadOnly.total).toBe(1);
    expect(leadOnly.contacts[0]!.fullName).toBe('Ana Silva');

    // Isolamento: a busca da org B não enxerga contatos/empresa da org A.
    const otherOrg = await listContacts(webDb, b.ctx, { query: 'padaria' });
    expect(otherOrg.total).toBe(0);
    const ownOrg = await listContacts(webDb, b.ctx, { query: 'ana' });
    expect(ownOrg.total).toBe(1);
    expect(ownOrg.contacts[0]!.companyName).toBeNull();
  });

  it('isolamento: outra organização não lista nem abre o contato', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    await runImport(a.ctx, [HEADER, `i1,Iso,iso@x.com,5511900000040,${EVIDENCE}`].join('\n'));
    const listA = await listContacts(webDb, a.ctx, {});
    const contactId = listA.contacts[0]!.contactId;
    const listB = await listContacts(webDb, b.ctx, {});
    expect(listB.total).toBe(0);
    await expect(getContactDetail(webDb, b.ctx, contactId)).rejects.toBeInstanceOf(RecordsError);
    await expect(getContactDetail(webDb, a.ctx, randomUUID())).rejects.toMatchObject({
      name: 'RecordsError',
      code: 'contact_not_found',
    });
  });
});
