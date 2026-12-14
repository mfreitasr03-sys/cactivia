import { randomBytes, randomUUID, sign as edSign } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  buildErasureCanonical,
  createSuppressionBlockSystem,
  eraseContact,
  ErasureError,
  ErasureTimeoutError,
  ERASURE_LIMITS,
  privateKeyFromSeed,
  publicKeyFromSeed,
  releaseSuppressionBlock,
  suppressionHmac,
  suppressionHmacExternalRef,
  suppressionHmacsAllVersions,
  suppressionHmacsExternalRefAllVersions,
  type ErasureIdentityTuple,
} from '../src/policy';
import {
  attemptSynchronousFilePurge,
  computeFilePurgeAggregate,
  IDENTITY_COLUMNS_BY_KIND,
} from '../src/policy/erasure';
import { ACTIVITY_IDENTITY_FIELDS, CONTACT_IDENTITY_FIELDS } from '../src/ingestion/catalog';
import { urls } from './env';
import { dbFailingQueries, failFirstS1CandidateRead } from './db-proxy';

/**
 * Etapa 2.7c-1 (D12): núcleo de exclusão. Semeadura direta via migrador
 * (contexto de organização por sessão); a operação roda pela web
 * (withMember, owner) como em produção.
 */

const webDb = createDatabase(urls.app, 'test-core-erasure-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-core-erasure-worker');

/** Texto completo do erro, desembrulhando a cadeia de causas do drizzle. */
function errText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  while (cur instanceof Error) {
    parts.push(cur.message);
    cur = (cur as { cause?: unknown }).cause;
  }
  return parts.join(' | ');
}
const migrator = new pg.Pool({ connectionString: urls.migrator });

const K1 = Buffer.alloc(32, 41).toString('base64');
const ring = parseSuppressionKeyring(`v1:${K1}`, 'v1');

// Chave de assinatura D12 dos testes: par gerado aqui; a PÚBLICA é
// registrada via migrador em ops.erasure_signing_keys. A privada fica só
// no ambiente do processo de teste (como no servidor).
const TEST_SIGN_SEED = randomBytes(32);
process.env['ERASURE_SIGNING_KEY_ID'] = 'test-k1';
process.env['ERASURE_SIGNING_PRIVATE_KEY'] = TEST_SIGN_SEED.toString('base64');

beforeAll(async () => {
  const c = await migrator.connect();
  try {
    await c.query(`delete from ops.erasure_signing_keys`);
    await c.query(
      `insert into ops.erasure_signing_keys (key_id, public_key, status)
       values ('test-k1', $1, 'current')`,
      [publicKeyFromSeed(TEST_SIGN_SEED)],
    );
  } finally {
    c.release();
  }
});

let seq = 0;
async function makeOrg(role: 'owner' | 'operator' = 'owner') {
  seq++;
  const user: AuthenticatedUser = { id: randomUUID(), email: `era-${seq}-${randomUUID()}@x.test` };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Era ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  if (role !== 'owner') {
    const c = await migrator.connect();
    try {
      await c.query(`select set_config('app.organization_id', $1, false)`, [org.organizationId]);
      await c.query(`update app.memberships set role = $1 where user_id = $2`, [role, user.id]);
    } finally {
      await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      c.release();
    }
  }
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
}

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

interface Seeded {
  contactId: string;
  emailChannelId: string;
  sourceId: string;
  jobId: string;
}

async function seedPerson(
  orgId: string,
  opts: {
    ctx?: { organizationId: string; userId: string };
    email?: string;
    whatsapp?: string;
    phone?: string;
    externalId?: string;
    withDeal?: boolean;
    companyLessDeals?: number;
    companyNamedAsContact?: boolean;
    fullName?: string;
  } = {},
): Promise<Seeded> {
  const { sourceId, jobId } = await withMember(webDb, opts.ctx!, async (tx) => {
    const src = await tx.execute<{ id: string }>(sql`
      insert into app.data_sources (organization_id, type, name, created_by)
      values (${orgId}, 'csv', ${`Fonte ${randomUUID().slice(0, 8)}`}, ${opts.ctx!.userId})
      returning id`);
    const job = await tx.execute<{ id: string }>(sql`
      insert into app.import_jobs (organization_id, data_source_id, kind, status, created_by)
      values (${orgId}, ${src.rows[0]!.id}, 'contacts', 'uploading', ${opts.ctx!.userId}) returning id`);
    return { sourceId: src.rows[0]!.id, jobId: job.rows[0]!.id };
  });
  return withOrg(orgId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, $2, 'lead') returning id`,
      [orgId, opts.fullName ?? 'Pessoa Teste'],
    );
    const contactId = ct[0]!.id;
    let emailChannelId = '';
    const addChannel = async (channel: string, value: string) => {
      const { rows } = await c.query<{ id: string }>(
        `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
         values ($1, $2, $3, $4) returning id`,
        [orgId, contactId, channel, value],
      );
      return rows[0]!.id;
    };
    if (opts.email) {
      emailChannelId = await addChannel('email', opts.email);
      await c.query(
        `insert into app.communication_permissions
           (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
            source, evidence, captured_at)
         values ($1, $2, 'email', 'commercial_reactivation', 'consent', 'granted',
                 'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
        [orgId, emailChannelId],
      );
    }
    if (opts.whatsapp) await addChannel('whatsapp', opts.whatsapp);
    if (opts.phone) await addChannel('phone', opts.phone);
    await c.query(
      `insert into app.timeline_events
         (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
       values ($1, $2, 'note', now(), 'csv_import', $3, 'interação')`,
      [orgId, contactId, randomUUID()],
    );
    await c.query(
      `insert into app.field_observations
         (organization_id, contact_id, field, value, source)
       values ($1, $2, 'full_name', '"Pessoa Teste"'::jsonb, 'csv_import')`,
      [orgId, contactId],
    );
    if (opts.externalId) {
      await c.query(
        `insert into app.external_refs (organization_id, data_source_id, entity_type, external_id, contact_id)
         values ($1, $2, 'contact', $3, $4)`,
        [orgId, sourceId, opts.externalId, contactId],
      );
    }
    for (let i = 0; i < (opts.companyLessDeals ?? 0); i++) {
      await c.query(
        `insert into app.deals (organization_id, contact_id, title, status, amount, currency)
         values ($1, $2, 'Avulso', 'open', 10, 'BRL')`,
        [orgId, contactId],
      );
    }
    if (opts.companyNamedAsContact) {
      const { rows: co } = await c.query<{ id: string }>(
        `insert into app.companies (organization_id, name, name_normalized, document)
         values ($1, $2, lower($2), '12345678000199') returning id`,
        [orgId, opts.fullName ?? 'Pessoa Teste'],
      );
      await c.query(`update app.contacts set company_id = $1 where id = $2`, [
        co[0]!.id,
        contactId,
      ]);
      await c.query(
        `insert into app.deals (organization_id, contact_id, company_id, title, status, amount, currency)
         values ($1, $2, $3, 'D', 'open', 10, 'BRL')`,
        [orgId, contactId, co[0]!.id],
      );
    }
    if (opts.withDeal) {
      const { rows: co } = await c.query<{ id: string }>(
        `insert into app.companies (organization_id, name, name_normalized)
         values ($1, 'Empresa Compradora', 'empresa compradora') returning id`,
        [orgId],
      );
      await c.query(
        `insert into app.deals (organization_id, contact_id, company_id, title, status, amount, currency,
                                loss_reason_raw, loss_reason_code, raw)
         values ($1, $2, $3, 'Proposta da Pessoa Teste', 'lost', 1000, 'BRL',
                 'motivo livre da Pessoa', 'price', '{"nome":"Pessoa Teste"}'::jsonb)`,
        [orgId, contactId, co[0]!.id],
      );
      // Negócio sem empresa: não pode ser desvinculado (deals_owner) — removido.
      await c.query(
        `insert into app.deals (organization_id, contact_id, title, status, amount, currency)
         values ($1, $2, 'Negócio avulso', 'open', 50, 'BRL')`,
        [orgId, contactId],
      );
    }
    // Staging vinculado + órfão (sem contact_id) com a mesma identidade.
    const identity = {
      externalId: opts.externalId ?? null,
      emails: opts.email ? [opts.email] : [],
      phones: opts.whatsapp ? [opts.whatsapp] : [],
    };
    await c.query(
      `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status, contact_id)
       values ($1, $2, 1, '{"email":"x"}'::jsonb, $3, 'committed', $4)`,
      [orgId, jobId, JSON.stringify({ kind: 'contacts', identity }), contactId],
    );
    await c.query(
      `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
       values ($1, $2, 2, '{"email":"x"}'::jsonb, $3, 'invalid')`,
      [orgId, jobId, JSON.stringify({ kind: 'contacts', identity })],
    );
    return { contactId, emailChannelId, sourceId, jobId };
  });
}

async function count(c: pg.PoolClient, q: string, params: unknown[]): Promise<number> {
  const { rows } = await c.query<{ n: number }>(q, params);
  return rows[0]!.n;
}

afterAll(async () => {
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

describe('eraseContact (PR 2.7c-1)', () => {
  it('exclusão completa: cascatas, staging, supressões dos 3 tipos, auditoria sem PII', async () => {
    const { ctx, user } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'alvo@x.com',
      whatsapp: '+5511987654321',
      externalId: 'CRM|42',
      withDeal: true,
    });
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
      requestRef: 'req-123',
    });
    expect(out.status).toBe('erased');
    if (out.status !== 'erased') return;
    expect(out.suppressionsEnsured).toBe(3); // email + phone + external_ref
    expect(out.counts.stagingRows).toBe(2);
    expect(out.counts.dealsDetached).toBe(1);
    expect(out.counts.dealsAnonymized).toBe(1);

    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.contact_channels where contact_id = $1`, [
          s.contactId,
        ]),
      ).toBe(0);
      expect(await count(c, `select count(*)::int n from app.communication_permissions`, [])).toBe(
        0,
      );
      expect(
        await count(c, `select count(*)::int n from app.timeline_events where contact_id = $1`, [
          s.contactId,
        ]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.field_observations where contact_id = $1`, [
          s.contactId,
        ]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.external_refs where contact_id = $1`, [
          s.contactId,
        ]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.import_rows where import_job_id = $1`, [
          s.jobId,
        ]),
      ).toBe(0);
      // Negócios preservados, sem conteúdo pessoal: o com empresa é
      // desvinculado; o sem empresa vira histórico anonimizado marcado.
      const { rows: deals } = await c.query(
        `select contact_id, company_id, title, loss_reason_raw, loss_reason_code, amount, raw,
                anonymized_by_erasure from app.deals order by amount desc`,
      );
      expect(deals).toHaveLength(2);
      expect(deals[0]).toMatchObject({
        contact_id: null,
        title: null,
        loss_reason_raw: null,
        loss_reason_code: 'price',
        raw: {},
        anonymized_by_erasure: false,
      });
      expect(deals[0]!.company_id).not.toBeNull();
      expect(String(deals[0].amount)).toContain('1000');
      expect(deals[1]).toMatchObject({
        contact_id: null,
        company_id: null,
        title: null,
        loss_reason_raw: null,
        raw: {},
        anonymized_by_erasure: true,
      });
      // Blocks: nenhum valor em claro; 3 identidades protegidas.
      const { rows: blocks } = await c.query(
        `select value_kind, channel, purpose, reason from app.suppression_entries where effect = 'block'`,
      );
      expect(blocks.map((b) => b.value_kind).sort()).toEqual(['email', 'external_ref', 'phone']);
      expect(
        blocks.every((b) => b.channel === 'all' && b.purpose === 'all' && b.reason === 'erasure'),
      ).toBe(true);
      // Auditoria sem PII.
      const { rows: audit } = await c.query(
        `select metadata::text as m from app.audit_log where action = 'contact.erased'`,
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]!.m).not.toContain('alvo@x.com');
      expect(audit[0]!.m).not.toContain('5511987654321');
      expect(audit[0]!.m).not.toContain('CRM|42');
      expect(audit[0]!.m).toContain('titular_request');
      expect(audit[0]!.m).toContain('req-123');
    });
    void user;
  });

  it('idempotência: segunda exclusão é contact_not_found e não duplica blocks', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'rep@x.com' });
    const first = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(first.status).toBe('erased');
    const second = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(second.status).toBe('contact_not_found');
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(1);
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
          [],
        ),
      ).toBe(1);
    });
  });

  it('cross-tenant e inexistente são indistinguíveis; operator é recusado', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const s = await seedPerson(a.ctx.organizationId, { ctx: a.ctx, email: 'iso@x.com' });
    const cross = await eraseContact(webDb, b.ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(cross.status).toBe('contact_not_found');
    const ghost = await eraseContact(webDb, b.ctx, ring, {
      contactId: randomUUID(),
      reasonCode: 'titular_request',
    });
    expect(ghost.status).toBe('contact_not_found');
    const op = await makeOrg('operator');
    const s2 = await seedPerson(op.ctx.organizationId, { ctx: op.ctx, email: 'op@x.com' });
    await expect(
      eraseContact(webDb, op.ctx, ring, { contactId: s2.contactId, reasonCode: 'titular_request' }),
    ).rejects.toBeInstanceOf(ErasureError);
  });

  it('telefone e WhatsApp do mesmo número geram UM block phone', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      whatsapp: '+5511911112222',
      phone: '+5511911112222',
    });
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'legal_order',
    });
    expect(out.status).toBe('erased');
    if (out.status === 'erased') expect(out.suppressionsEnsured).toBe(1);
  });

  it('divergência roteirizada: canal inserido após a pré-leitura entra na 2ª transação', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'div@x.com' });
    let calls = 0;
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      {
        afterPreRead: async () => {
          calls++;
          if (calls === 1) {
            await withOrg(ctx.organizationId, async (c) => {
              await c.query(
                `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
                 values ($1, $2, 'email', 'novo@x.com')`,
                [ctx.organizationId, s.contactId],
              );
            });
          }
        },
      },
    );
    expect(out.status).toBe('erased');
    if (out.status === 'erased') expect(out.suppressionsEnsured).toBe(2);
    expect(calls).toBe(2);
  });

  it('divergência persistente retorna erasure_unstable sem alterar nada', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'uns@x.com' });
    let n = 0;
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      {
        afterPreRead: async () => {
          n++;
          await withOrg(ctx.organizationId, async (c) => {
            await c.query(
              `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
               values ($1, $2, 'email', $3)`,
              [ctx.organizationId, s.contactId, `extra${n}@x.com`],
            );
          });
        },
      },
    );
    expect(out.status).toBe('erasure_unstable');
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
    });
  });

  it('lock_timeout retorna erasure_busy: consolidação segurando o lock da identidade', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'busy@x.com' });
    const holder = await migrator.connect();
    try {
      await holder.query('begin');
      await holder.query(`select set_config('app.organization_id', $1, true)`, [
        ctx.organizationId,
      ]);
      await holder.query(`select pg_advisory_xact_lock(hashtext('import:email:busy@x.com'))`);
      const out = await eraseContact(webDb, ctx, ring, {
        contactId: s.contactId,
        reasonCode: 'titular_request',
      });
      expect(out.status).toBe('erasure_busy');
    } finally {
      await holder.query('rollback').catch(() => null);
      holder.release();
    }
    // A espera é o próprio lock_timeout (5 s) + folga de execução.
  }, 15_000);

  it('duas exclusões concorrentes do mesmo contato: uma apaga, outra não encontra — sem deadlock', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'race@x.com' });
    const [r1, r2] = await Promise.all([
      eraseContact(webDb, ctx, ring, { contactId: s.contactId, reasonCode: 'titular_request' }),
      eraseContact(webDb, ctx, ring, { contactId: s.contactId, reasonCode: 'titular_request' }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toContain('erased');
    expect(statuses.some((x) => x === 'contact_not_found' || x === 'erasure_busy')).toBe(true);
  });

  it('acima do teto de registros: erasure_requires_async com rollback integral', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'cap@x.com', withDeal: true });
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      { maxAffectedRowsOverride: 3 },
    );
    expect(out.status).toBe('erasure_requires_async');
    await withOrg(ctx.organizationId, async (c) => {
      // Nada mudou: contato, blocks (zero), negócio e staging intactos.
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.deals where contact_id = $1`, [
          s.contactId,
        ]),
      ).toBe(2);
      expect(
        await count(c, `select count(*)::int n from app.import_rows where import_job_id = $1`, [
          s.jobId,
        ]),
      ).toBe(2);
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
          [],
        ),
      ).toBe(0);
    });
  });

  it('dealsAnonymized sozinho estoura o teto: requires_async e rollback integral', async () => {
    const { ctx } = await makeOrg();
    // Base sem negócios: canais 1 + permissão 1 + evento 1 + observação 1 + staging 2 = 6.
    const withDeals = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'capd@x.com',
      companyLessDeals: 6,
    });
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: withDeals.contactId, reasonCode: 'titular_request' },
      { maxAffectedRowsOverride: 10 },
    );
    // 6 (base) + 6 dealsAnonymized = 12 > 10: os preservados sem empresa decidem o estouro.
    expect(out.status).toBe('erasure_requires_async');
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [
          withDeals.contactId,
        ]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.deals where contact_id = $1`, [
          withDeals.contactId,
        ]),
      ).toBe(6);
      expect(
        await count(c, `select count(*)::int n from app.import_rows where import_job_id = $1`, [
          withDeals.jobId,
        ]),
      ).toBe(2);
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
          [],
        ),
      ).toBe(0);
    });
    // Controle: a mesma base SEM os negócios removidos cabe no mesmo teto.
    const plain = await seedPerson(ctx.organizationId, { ctx, email: 'capc@x.com' });
    const ok = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: plain.contactId, reasonCode: 'titular_request' },
      { maxAffectedRowsOverride: 10 },
    );
    expect(ok.status).toBe('erased');
  });

  it('prazo total usa relógio monotônico injetado: salto determinístico aborta sem esperar 25s', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'clk@x.com' });
    let calls = 0;
    const fakeNow = () => {
      calls++;
      // 1ª leitura: início (0). Da verificação em diante: além do prazo.
      return calls <= 1 ? 0 : ERASURE_LIMITS.totalDeadlineMs + 1;
    };
    const t0 = Date.now();
    // Orçamento esgotado = ERRO OPERACIONAL (decisão da fronteira única),
    // não mais desfecho tipado: a exclusão nem começa.
    await expect(
      eraseContact(
        webDb,
        ctx,
        ring,
        { contactId: s.contactId, reasonCode: 'titular_request' },
        { monotonicNow: fakeNow },
      ),
    ).rejects.toBeInstanceOf(ErasureTimeoutError);
    expect(Date.now() - t0).toBeLessThan(20_000); // não esperou o prazo real
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
    });
  });

  it('companies nunca é alterado: nome coincidente com o titular permanece intacto (J-1 pendente)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'mei@x.com',
      companyNamedAsContact: true,
      fullName: 'Pessoa Teste',
    });
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query(`select name, name_normalized, document from app.companies`);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        name: 'Pessoa Teste',
        name_normalized: 'pessoa teste',
        document: '12345678000199',
      });
    });
  });

  it('integridade: negócio comum sem contato e sem empresa é rejeitado pelo banco', async () => {
    const { ctx } = await makeOrg();
    await withOrg(ctx.organizationId, async (c) => {
      await expect(
        c.query(`insert into app.deals (organization_id, title, status) values ($1, 'X', 'open')`, [
          ctx.organizationId,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
      // Com contato ou com empresa, o negócio comum continua aceito.
      const s = await seedPerson(ctx.organizationId, { ctx, email: 'ok2@x.com', withDeal: true });
      expect(await count(c, `select count(*)::int n from app.deals`, [])).toBe(2);
      void s;
      // Marca com contato ainda vinculado também viola o CHECK.
      await expect(
        c.query(
          `insert into app.deals (organization_id, contact_id, status, anonymized_by_erasure)
           values ($1, $2, 'open', true)`,
          [ctx.organizationId, s.contactId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('a marca não pode ser definida por usuário comum (operator via web)', async () => {
    const op = await makeOrg('operator');
    const s = await seedPerson(op.ctx.organizationId, {
      ctx: op.ctx,
      email: 'mk@x.com',
      companyLessDeals: 1,
    });
    // Operator não tem política de UPDATE em deals: a linha nem é visível
    // para escrita — 0 linhas afetadas, marca intacta.
    const { sql } = await import('drizzle-orm');
    // Desde a migration 0017, a web não tem grant da coluna: o UPDATE direto
    // é recusado para qualquer papel web, inclusive owner/admin.
    await expect(
      withMember(webDb, op.ctx, async (tx) =>
        tx.execute<{ id: string }>(sql`
          update app.deals set anonymized_by_erasure = true, contact_id = null
           where contact_id = ${s.contactId} returning id`),
      ),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('permission denied'));
    // E a web não tem INSERT em deals: marcar na criação é impossível.
    await expect(
      withMember(webDb, op.ctx, async (tx) =>
        tx.execute(sql`
          insert into app.deals (organization_id, status, anonymized_by_erasure)
          values (${op.ctx.organizationId}, 'open', true)`),
      ),
    ).rejects.toThrow();
    await withOrg(op.ctx.organizationId, async (c) => {
      const { rows } = await c.query(`select anonymized_by_erasure from app.deals`);
      expect(rows.every((d) => d.anonymized_by_erasure === false)).toBe(true);
    });
  });

  it('consumidores: detalhe de outro contato não lista o histórico anonimizado nem quebra', async () => {
    const { ctx } = await makeOrg();
    const alvo = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'h1@x.com',
      companyLessDeals: 2,
    });
    const outro = await seedPerson(ctx.organizationId, { ctx, email: 'h2@x.com', withDeal: true });
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: alvo.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    const { getContactDetail, listContacts } = await import('../src/records');
    const detail = await getContactDetail(webDb, ctx, outro.contactId);
    expect(detail.deals.total).toBe(2); // só os negócios do outro contato
    const list = await listContacts(webDb, ctx, { page: 1, pageSize: 10 });
    expect(list.total).toBe(1);
  });

  it('marca protegida pelo banco: UPDATE direto é recusado para web (owner/operator) e worker', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'prot@x.com',
      companyLessDeals: 1,
    });
    const { sql } = await import('drizzle-orm');
    // Owner via papel web: sem grant da coluna, o UPDATE direto é recusado.
    await expect(
      withMember(webDb, ctx, async (tx) =>
        tx.execute(sql`
          update app.deals set anonymized_by_erasure = true, contact_id = null
           where contact_id = ${s.contactId}`),
      ),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('permission denied'));
    // Worker: idem, com cliente dedicado no papel real.
    const { Client } = await import('pg');
    const wc = new Client({ connectionString: process.env['DATABASE_URL_WORKER']! });
    await wc.connect();
    try {
      await wc.query('begin');
      await wc.query(`select set_config('app.organization_id', $1, true)`, [ctx.organizationId]);
      await expect(
        wc.query(
          `update app.deals set anonymized_by_erasure = true, contact_id = null where contact_id = $1`,
          [s.contactId],
        ),
      ).rejects.toSatisfy((e: unknown) => errText(e).includes('permission denied'));
      await wc.query('rollback');
    } finally {
      await wc.end();
    }
    await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query(`select anonymized_by_erasure from app.deals`);
      expect(rows.every((d) => d.anonymized_by_erasure === false)).toBe(true);
    });
  });

  it('funções auxiliares não são executáveis por retorna_app: marcação direta é recusada', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'fn@x.com', companyLessDeals: 1 });
    const { sql } = await import('drizzle-orm');
    const dealId = await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string }>(`select id from app.deals limit 1`);
      return rows[0]!.id;
    });
    // Desde a 0019 o EXECUTE foi revogado: nem com auditoria na transação
    // a web alcança a função — só app.erase_contact(...) executa a marca.
    await expect(
      withMember(webDb, ctx, async (tx) =>
        tx.execute(sql`select app.mark_deal_anonymized_by_erasure(${dealId}::uuid)`),
      ),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('permission denied'));
    void s;
  });

  it('funções auxiliares não são executáveis por retorna_app: operator também é recusado', async () => {
    const op = await makeOrg('operator');
    const s = await seedPerson(op.ctx.organizationId, {
      ctx: op.ctx,
      email: 'fn2@x.com',
      companyLessDeals: 1,
    });
    const { sql } = await import('drizzle-orm');
    const dealId = await withOrg(op.ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string }>(`select id from app.deals limit 1`);
      return rows[0]!.id;
    });
    await expect(
      withMember(webDb, op.ctx, async (tx) =>
        tx.execute(sql`select app.mark_deal_anonymized_by_erasure(${dealId}::uuid)`),
      ),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('permission denied'));
    void s;
  });

  it('falha na auditoria reverte marca, sanitização, supressões e exclusão', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'rb@x.com', companyLessDeals: 1 });
    // Sabotagem controlada: desde a 0018 a auditoria é gravada pela função
    // restrita (dono: migrador) — sem INSERT do migrador em audit_log, a
    // gravação falha e a transação inteira da exclusão deve reverter.
    const { Client } = await import('pg');
    const mc = new Client({ connectionString: process.env['DATABASE_URL_MIGRATOR']! });
    await mc.connect();
    try {
      await mc.query(`revoke insert on app.audit_log from retorna_migrator`);
      await expect(
        eraseContact(webDb, ctx, ring, { contactId: s.contactId, reasonCode: 'titular_request' }),
      ).rejects.toThrow();
    } finally {
      await mc.query(`grant insert on app.audit_log to retorna_migrator`);
      await mc.end();
    }
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
      const { rows } = await c.query(`select anonymized_by_erasure, title from app.deals`);
      expect(rows[0]).toMatchObject({ anonymized_by_erasure: false, title: 'Avulso' });
    });
  });

  it('falsificação: auditoria forjada NÃO autoriza a marca fora do eraseContact', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'forge@x.com',
      companyLessDeals: 1,
    });
    const { sql } = await import('drizzle-orm');
    const dealId = await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string }>(`select id from app.deals limit 1`);
      return rows[0]!.id;
    });
    // Passo 1: owner, pelo papel web real, tenta INSERIR um contact.erased
    // forjado, com exatamente os campos que a função procura.
    let forgedInsertOk = true;
    try {
      await withMember(webDb, ctx, async (tx) => {
        await tx.execute(sql`
          insert into app.audit_log
            (organization_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
          values (${ctx.organizationId}, 'user', ${ctx.userId}, 'contact.erased', 'contact',
                  ${s.contactId}, ${JSON.stringify({ reasonCode: 'titular_request', counts: {}, suppressionsEnsured: 3 })}::jsonb)`);
      });
    } catch {
      forgedInsertOk = false;
    }
    // Passo 2: se o insert passou, tenta chamar a função na sequência.
    let markOk = false;
    if (forgedInsertOk) {
      try {
        await withMember(webDb, ctx, async (tx) => {
          await tx.execute(sql`select app.mark_deal_anonymized_by_erasure(${dealId}::uuid)`);
        });
        markOk = true;
      } catch {
        markOk = false;
      }
    }
    // A garantia: a falsificação não pode produzir a marca.
    expect(forgedInsertOk).toBe(false);
    expect(markOk).toBe(false);
    await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query(
        `select anonymized_by_erasure, title, contact_id from app.deals`,
      );
      expect(rows[0]).toMatchObject({ anonymized_by_erasure: false, title: 'Avulso' });
      expect(rows[0]!.contact_id).toBe(s.contactId); // contato intacto
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
    });
  });

  it('sem keyring, falha fechada antes de tocar em qualquer dado', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'nk@x.com' });
    await expect(
      eraseContact(webDb, ctx, null, { contactId: s.contactId, reasonCode: 'titular_request' }),
    ).rejects.toThrow();
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
    });
  });

  it('staging de outra pessoa no mesmo job é preservado', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'um@x.com' });
    const other = await seedPerson(ctx.organizationId, { ctx, email: 'outro@x.com' });
    void other;
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    await withOrg(ctx.organizationId, async (c) => {
      // Linhas do outro contato (job dele) intactas; as do alvo (job dele), zero.
      expect(
        await count(c, `select count(*)::int n from app.import_rows where import_job_id = $1`, [
          s.jobId,
        ]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [other.contactId]),
      ).toBe(1);
    });
  });
});

describe('fronteira única D12 (migration 0019)', () => {
  async function tuplesFor(orgId: string, contactId: string): Promise<ErasureIdentityTuple[]> {
    return withOrg(orgId, async (c) => {
      const ch = await c.query<{ channel: string; v: string }>(
        `select channel, value_normalized as v from app.contact_channels where contact_id = $1`,
        [contactId],
      );
      const rf = await c.query<{ ds: string; eid: string }>(
        `select data_source_id as ds, external_id as eid from app.external_refs
          where contact_id = $1 and entity_type = 'contact'`,
        [contactId],
      );
      const hex = (b: Buffer) => b.toString('hex');
      const tuples: ErasureIdentityTuple[] = [];
      for (const row of ch.rows.filter((r) => r.channel === 'email')) {
        tuples.push({
          kind: 'email',
          origin: '',
          value: row.v,
          hmac: hex(suppressionHmac(ring!, orgId, 'email', row.v, ring!.currentVersion)),
          allHmacs: suppressionHmacsAllVersions(ring!, orgId, 'email', row.v)
            .map((x) => hex(x.hmac))
            .sort(),
        });
      }
      const phones = [...new Set(ch.rows.filter((r) => r.channel !== 'email').map((r) => r.v))];
      for (const v of phones) {
        tuples.push({
          kind: 'phone',
          origin: '',
          value: v,
          hmac: hex(suppressionHmac(ring!, orgId, 'phone', v, ring!.currentVersion)),
          allHmacs: suppressionHmacsAllVersions(ring!, orgId, 'phone', v)
            .map((x) => hex(x.hmac))
            .sort(),
        });
      }
      for (const r of rf.rows) {
        tuples.push({
          kind: 'external_ref',
          origin: r.ds,
          value: r.eid,
          hmac: hex(suppressionHmacExternalRef(ring!, orgId, r.ds, r.eid, ring!.currentVersion)),
          allHmacs: suppressionHmacsExternalRefAllVersions(ring!, orgId, r.ds, r.eid)
            .map((b) => hex(b))
            .sort(),
        });
      }
      return tuples;
    });
  }

  function signTuples(
    seed: Buffer,
    args: {
      organizationId: string;
      contactId: string;
      actorUserId: string;
      reasonCode: string;
      requestRef?: string;
      keyId: string;
      tuples: ErasureIdentityTuple[];
    },
  ): Buffer {
    return edSign(
      null,
      buildErasureCanonical({
        organizationId: args.organizationId,
        contactId: args.contactId,
        actorUserId: args.actorUserId,
        reasonCode: args.reasonCode,
        requestRef: args.requestRef,
        signingKeyId: args.keyId,
        suppressionVersion: ring!.currentVersion,
        tuples: args.tuples,
      }),
      privateKeyFromSeed(seed),
    );
  }

  async function callErase(
    ctx: { organizationId: string; userId: string },
    args: {
      contactId: string;
      reasonCode?: string;
      requestRef?: string;
      keyId?: string;
      tuples: ErasureIdentityTuple[];
      signature: Buffer;
    },
  ): Promise<{ outcome: string; counts?: unknown }> {
    const { sql: dsql } = await import('drizzle-orm');
    return withMember(webDb, ctx, async (tx) => {
      const rows = await tx.execute<{ result: { outcome: string; counts?: unknown } }>(dsql`
        select app.erase_contact(
          ${args.contactId}::uuid, ${args.reasonCode ?? 'titular_request'},
          ${args.requestRef ?? null}, ${args.keyId ?? 'test-k1'}, ${ring!.currentVersion},
          ${JSON.stringify(args.tuples)}::jsonb,
          ${'\\x' + args.signature.toString('hex')}::bytea, 20000) as result`);
      return rows.rows[0]!.result;
    });
  }

  it('chamada direta com assinatura válida apaga: Node assina, PostgreSQL verifica', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'direto@x.com',
      externalId: 'CRM-1',
    });
    const tuples = await tuplesFor(ctx.organizationId, s.contactId);
    const signature = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: s.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples,
    });
    const out = await callErase(ctx, { contactId: s.contactId, tuples, signature });
    expect(out.outcome).toBe('erased');
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(0);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(2);
    });
  });

  it('assinatura de outra chave é rejeitada (invalid_signature), sem efeitos', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'wrong@x.com' });
    const tuples = await tuplesFor(ctx.organizationId, s.contactId);
    const signature = signTuples(randomBytes(32), {
      organizationId: ctx.organizationId,
      contactId: s.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples,
    });
    await expect(callErase(ctx, { contactId: s.contactId, tuples, signature })).rejects.toSatisfy(
      (e: unknown) => errText(e).includes('invalid_signature'),
    );
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
    });
  });

  it('adulterar o HMAC de uma tupla invalida a assinatura', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'tamper@x.com' });
    const tuples = await tuplesFor(ctx.organizationId, s.contactId);
    const signature = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: s.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples,
    });
    const forged = tuples.map((t) => ({ ...t, hmac: 'ff'.repeat(32) }));
    await expect(
      callErase(ctx, { contactId: s.contactId, tuples: forged, signature }),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('invalid_signature'));
  });

  it('tupla omitida ou extra: conjunto divergente retorna erasure_unstable, sem efeitos', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'omit@x.com',
      whatsapp: '+5511911112222',
    });
    const tuples = await tuplesFor(ctx.organizationId, s.contactId);
    const omitted = tuples.filter((t) => t.kind !== 'phone');
    const sigOmit = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: s.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples: omitted,
    });
    const out = await callErase(ctx, {
      contactId: s.contactId,
      tuples: omitted,
      signature: sigOmit,
    });
    expect(out.outcome).toBe('erasure_unstable');
    const extra: ErasureIdentityTuple[] = [
      ...tuples,
      {
        kind: 'email',
        origin: '',
        value: 'extra@x.com',
        hmac: 'aa'.repeat(32),
        allHmacs: ['aa'.repeat(32)],
      },
    ];
    const sigExtra = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: s.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples: extra,
    });
    const out2 = await callErase(ctx, {
      contactId: s.contactId,
      tuples: extra,
      signature: sigExtra,
    });
    expect(out2.outcome).toBe('erasure_unstable');
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
    });
  });

  it('troca de contato, motivo ou ator invalida a assinatura', async () => {
    const { ctx } = await makeOrg();
    const a = await seedPerson(ctx.organizationId, { ctx, email: 'swap-a@x.com' });
    const b = await seedPerson(ctx.organizationId, { ctx, email: 'swap-b@x.com' });
    const tuplesA = await tuplesFor(ctx.organizationId, a.contactId);
    const sigA = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: a.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples: tuplesA,
    });
    // Assinado para A (canônico com o id de A), apresentado para B com as
    // tuplas do próprio B: os conjuntos batem, mas a assinatura não cobre B.
    const tuplesB = await tuplesFor(ctx.organizationId, b.contactId);
    const sigForAWithB = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: a.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples: tuplesB,
    });
    await expect(
      callErase(ctx, { contactId: b.contactId, tuples: tuplesB, signature: sigForAWithB }),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('invalid_signature'));
    // Assinado com um motivo, chamado com outro.
    await expect(
      callErase(ctx, {
        contactId: a.contactId,
        reasonCode: 'legal_order',
        tuples: tuplesA,
        signature: sigA,
      }),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('invalid_signature'));
    // Assinado por um ator, executado por outro owner da mesma organização.
    const other = await makeOrg();
    const otherEmail = await withOrg(other.ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ email: string }>(
        `select email from app.memberships where user_id = $1`,
        [other.ctx.userId],
      );
      return rows[0]!.email;
    });
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `insert into app.memberships (organization_id, user_id, email, role, status)
         values ($1, $2, $3, 'owner', 'active')`,
        [ctx.organizationId, other.ctx.userId, otherEmail],
      );
    });
    const ctxOther = { organizationId: ctx.organizationId, userId: other.ctx.userId };
    await expect(
      callErase(ctxOther, { contactId: a.contactId, tuples: tuplesA, signature: sigA }),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('invalid_signature'));
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.contacts`, [])).toBe(2);
    });
  });

  it('alteração de requestRef invalida a assinatura', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'ref@x.com' });
    const tuples = await tuplesFor(ctx.organizationId, s.contactId);
    const signature = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: s.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      requestRef: 'REQ-1',
      keyId: 'test-k1',
      tuples,
    });
    await expect(
      callErase(ctx, { contactId: s.contactId, requestRef: 'REQ-2', tuples, signature }),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('invalid_signature'));
    const out = await callErase(ctx, {
      contactId: s.contactId,
      requestRef: 'REQ-1',
      tuples,
      signature,
    });
    expect(out.outcome).toBe('erased');
  });

  it('rotação: chave anterior verifica na janela; aposentada é recusada', async () => {
    const { ctx } = await makeOrg();
    const seedA = randomBytes(32);
    const seedB = randomBytes(32);
    const mc = await migrator.connect();
    const setKey = async (keyId: string, seed: Buffer, status: string) => {
      await mc.query(
        `insert into ops.erasure_signing_keys (key_id, public_key, status) values ($1, $2, $3)
         on conflict (key_id) do update set public_key = excluded.public_key, status = excluded.status`,
        [keyId, publicKeyFromSeed(seed), status],
      );
    };
    try {
      await mc.query(
        `update ops.erasure_signing_keys set status = 'previous' where key_id = 'test-k1'`,
      );
      await setKey('rot-a', seedA, 'current');
      const s1 = await seedPerson(ctx.organizationId, { ctx, email: 'rot1@x.com' });
      const t1 = await tuplesFor(ctx.organizationId, s1.contactId);
      const sig1 = signTuples(seedA, {
        organizationId: ctx.organizationId,
        contactId: s1.contactId,
        actorUserId: ctx.userId,
        reasonCode: 'titular_request',
        keyId: 'rot-a',
        tuples: t1,
      });
      expect(
        (
          await callErase(ctx, {
            contactId: s1.contactId,
            keyId: 'rot-a',
            tuples: t1,
            signature: sig1,
          })
        ).outcome,
      ).toBe('erased');
      // Rotação: A vira previous, B vira current — A ainda verifica.
      await mc.query(
        `update ops.erasure_signing_keys set status = 'previous' where key_id = 'rot-a'`,
      );
      await setKey('rot-b', seedB, 'current');
      const s2 = await seedPerson(ctx.organizationId, { ctx, email: 'rot2@x.com' });
      const t2 = await tuplesFor(ctx.organizationId, s2.contactId);
      const sig2 = signTuples(seedA, {
        organizationId: ctx.organizationId,
        contactId: s2.contactId,
        actorUserId: ctx.userId,
        reasonCode: 'titular_request',
        keyId: 'rot-a',
        tuples: t2,
      });
      expect(
        (
          await callErase(ctx, {
            contactId: s2.contactId,
            keyId: 'rot-a',
            tuples: t2,
            signature: sig2,
          })
        ).outcome,
      ).toBe('erased');
      // Aposentada: nem a chave é encontrada.
      await mc.query(
        `update ops.erasure_signing_keys set status = 'retired', retired_at = now() where key_id = 'rot-a'`,
      );
      const s3 = await seedPerson(ctx.organizationId, { ctx, email: 'rot3@x.com' });
      const t3 = await tuplesFor(ctx.organizationId, s3.contactId);
      const sig3 = signTuples(seedA, {
        organizationId: ctx.organizationId,
        contactId: s3.contactId,
        actorUserId: ctx.userId,
        reasonCode: 'titular_request',
        keyId: 'rot-a',
        tuples: t3,
      });
      await expect(
        callErase(ctx, { contactId: s3.contactId, keyId: 'rot-a', tuples: t3, signature: sig3 }),
      ).rejects.toSatisfy((e: unknown) => errText(e).includes('signing_key_unavailable'));
    } finally {
      await mc.query(`delete from ops.erasure_signing_keys where key_id in ('rot-a', 'rot-b')`);
      await mc.query(
        `update ops.erasure_signing_keys set status = 'current' where key_id = 'test-k1'`,
      );
      mc.release();
    }
  });

  it('replay da mesma requisição assinada não apaga um estado diferente', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'replay@x.com' });
    const tuples = await tuplesFor(ctx.organizationId, s.contactId);
    const signature = signTuples(TEST_SIGN_SEED, {
      organizationId: ctx.organizationId,
      contactId: s.contactId,
      actorUserId: ctx.userId,
      reasonCode: 'titular_request',
      keyId: 'test-k1',
      tuples,
    });
    expect((await callErase(ctx, { contactId: s.contactId, tuples, signature })).outcome).toBe(
      'erased',
    );
    const replay = await callErase(ctx, { contactId: s.contactId, tuples, signature });
    expect(replay.outcome).toBe('contact_not_found');
    await withOrg(ctx.organizationId, async (c) => {
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(1);
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
          [],
        ),
      ).toBe(1);
    });
  });

  it('SQL direto não executa operações parciais: DELETE/UPDATE da web são recusados', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, {
      ctx,
      email: 'sql@x.com',
      companyLessDeals: 1,
    });
    const { sql: dsql } = await import('drizzle-orm');
    const attempts: [string, () => Promise<unknown>][] = [
      [
        'delete contacts',
        () =>
          withMember(webDb, ctx, (tx) =>
            tx.execute(dsql`delete from app.contacts where id = ${s.contactId}`),
          ),
      ],
      [
        'delete import_rows',
        () =>
          withMember(webDb, ctx, (tx) =>
            tx.execute(dsql`delete from app.import_rows where contact_id = ${s.contactId}`),
          ),
      ],
      [
        'delete deals',
        () =>
          withMember(webDb, ctx, (tx) =>
            tx.execute(dsql`delete from app.deals where contact_id = ${s.contactId}`),
          ),
      ],
      [
        'update deals',
        () =>
          withMember(webDb, ctx, (tx) =>
            tx.execute(dsql`update app.deals set title = null where contact_id = ${s.contactId}`),
          ),
      ],
      [
        'record audit fn',
        () =>
          withMember(webDb, ctx, (tx) =>
            tx.execute(
              dsql`select app.record_contact_erasure_audit(${s.contactId}::uuid, 'titular_request', null, '{}'::jsonb, 0)`,
            ),
          ),
      ],
    ];
    for (const [name, fn] of attempts) {
      await expect(fn(), name).rejects.toSatisfy((e: unknown) =>
        errText(e).includes('permission denied'),
      );
    }
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
    });
  });

  it('falha ao gravar supressões reverte a operação inteira', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'supfail@x.com' });
    const { Client } = await import('pg');
    const mc = new Client({ connectionString: process.env['DATABASE_URL_MIGRATOR']! });
    await mc.connect();
    try {
      await mc.query(`revoke insert on app.suppression_entries from retorna_migrator`);
      await expect(
        eraseContact(webDb, ctx, ring, { contactId: s.contactId, reasonCode: 'titular_request' }),
      ).rejects.toThrow();
    } finally {
      await mc.query(`grant insert on app.suppression_entries to retorna_migrator`);
      await mc.end();
    }
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
          [],
        ),
      ).toBe(0);
    });
  });

  it('watchdog cancela a operação em andamento: rollback, locks livres e pool íntegro', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'heavy@x.com' });
    // 2500 negócios sem empresa: a função passa um tempo real no laço de
    // marcação. O trigger abaixo garante que ela ainda esteja em execução
    // quando o watchdog disparar (20 ms), sem depender do volume.
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `insert into app.deals (organization_id, contact_id, title, status, amount, currency)
         select $1, $2, 'Avulso', 'open', 10, 'BRL' from generate_series(1, 2500)`,
        [ctx.organizationId, s.contactId],
      );
    });
    // Barreira determinística, restrita à fixture: no primeiro UPDATE de um
    // negócio deste contato, o trigger toma um lock consultivo de SESSÃO
    // (sobrevive ao rollback, logo é observável depois do cancelamento) e
    // dorme 3 s. O watchdog é armado 100 ms antes do statement_timeout
    // (stmtMs − 100) e cancela a instrução durante o sono; a janela de
    // disparo é asseverada abaixo com tetos derivados dessa construção.
    //
    // Por que 2.000 ms e não 120 ms: com 120 ms o watchdog dispararia aos
    // 20 ms, mas a função leva ~15–25 ms só no trabalho pré-laço
    // (snapshots, verificação, contagens, supressões, auditoria) antes do
    // primeiro UPDATE — a entrada no trigger disputaria o watchdog, outra
    // corrida. Com 2.000 ms a prova é a mesma (watchdog =
    // statement_timeout − 100 ms, em qualquer orçamento) e a entrada no
    // trigger tem ~1,9 s de folga.
    const LOCK_A = 202612;
    const LOCK_B = 7;
    const triggerFn = 'app.test_watchdog_probe';
    const triggerName = 'test_watchdog_probe_trigger';
    const mc = await migrator.connect();
    try {
      await mc.query(
        `create or replace function ${triggerFn}() returns trigger language plpgsql as $$
         begin
           perform pg_advisory_lock(${LOCK_A}, ${LOCK_B});
           perform pg_sleep(3);
           return new;
         end; $$`,
      );
      await mc.query(
        `create trigger ${triggerName} before update on app.deals
         for each row when (old.contact_id = '${s.contactId}'::uuid)
         execute function ${triggerFn}()`,
      );
    } finally {
      mc.release();
    }
    // O lock de sessão fica retido pela conexão do pool após o rollback; a
    // chave é exclusiva deste teste e é liberada ao fim do processo.
    const cancels: Array<{ pid: number; canceled: boolean; atMs: number }> = [];
    const startedAt = performance.now();
    // Medido na rejeição, ANTES da limpeza do finally: drop trigger/function
    // são round-trips que nada têm a ver com o cancelamento e, contados no
    // relógio, eram parte do flake deste teste.
    const rejected = { atMs: Number.NaN };
    try {
      await expect(
        eraseContact(
          webDb,
          ctx,
          ring,
          { contactId: s.contactId, reasonCode: 'titular_request' },
          {
            totalDeadlineMsOverride: 2000,
            onWatchdogCancel: (info) => {
              cancels.push({ ...info, atMs: performance.now() - startedAt });
            },
          },
        ),
      ).rejects.toBeInstanceOf(ErasureTimeoutError);
      rejected.atMs = performance.now() - startedAt;
    } finally {
      // Trigger removido mesmo se o teste falhar, antes da 2ª exclusão.
      const dc = await migrator.connect();
      try {
        await dc.query(`drop trigger if exists ${triggerName} on app.deals`);
        await dc.query(`drop function if exists ${triggerFn}()`);
      } finally {
        dc.release();
      }
    }
    // 1) O watchdog pediu o cancelamento do backend correto e o Postgres
    // confirmou o envio do sinal (canceled=true só sai do pg_cancel_backend,
    // que só o watchdog chama). Tetos derivados da construção, não folga
    // arbitrária:
    // - piso 1.800 ms: o timer é armado com stmtMs − 100, onde stmtMs é o
    //   orçamento restante no cálculo — o disparo não pode anteceder
    //   ~1.900 ms do início (timer não dispara adiantado);
    // - teto 2.100 ms = prazo (2.000) + a mesma margem de 100 ms que separa
    //   watchdog e statement_timeout: entre o cálculo do orçamento restante
    //   e o armamento do timer há round-trips de setup da transação, e o
    //   callback ainda espera o RTT do pg_cancel_backend — exigir < 2.000
    //   dava < 100 ms para tudo isso e era o flake sob carga;
    // - rejeição < 3.000 ms: o pg_sleep(3) do trigger só terminaria depois
    //   de 3 s da entrada (que é posterior ao início), logo rejeitar antes
    //   prova que a instrução foi cancelada, não que dormiu até o fim.
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.canceled).toBe(true);
    expect(cancels[0]!.atMs).toBeGreaterThan(1800);
    expect(cancels[0]!.atMs).toBeLessThan(2100);
    expect(rejected.atMs).toBeLessThan(3000);
    // 2) A instrução entrou no trigger: o lock consultivo de sessão está
    // retido exatamente pelo backend que o watchdog cancelou.
    const lockPid = await withOrg(ctx.organizationId, async (c) => {
      const r = await c.query<{ pid: number | null }>(
        `select pid from pg_locks
          where locktype = 'advisory' and classid = $1 and objid = $2 and granted`,
        [LOCK_A, LOCK_B],
      );
      return r.rows[0]?.pid ?? null;
    });
    expect(lockPid).toBe(cancels[0]!.pid);
    // 3) Rollback integral: nada parcial permaneceu.
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(
        await count(c, `select count(*)::int n from app.deals where anonymized_by_erasure`, []),
      ).toBe(0);
      expect(
        await count(
          c,
          `select count(*)::int n from app.deals where contact_id = $1 and title = 'Avulso'`,
          [s.contactId],
        ),
      ).toBe(2500);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
      expect(
        await count(
          c,
          `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
          [],
        ),
      ).toBe(0);
    });
    // Pool e locks saudáveis: a mesma exclusão, sem o prazo curto, conclui.
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
  }, 60_000);

  it('timeout após divergência NÃO inicia a segunda tentativa', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'gate@x.com' });
    // Sequência do relógio injetado: início=0; checagens da 1ª tentativa
    // pequenas; a checagem do portão (após o unstable) salta além do prazo.
    const seqVals = [0, 10, 10, ERASURE_LIMITS.totalDeadlineMs + 1];
    let calls = 0;
    const fakeNow = () => seqVals[Math.min(calls++, seqVals.length - 1)]!;
    await expect(
      eraseContact(
        webDb,
        ctx,
        ring,
        { contactId: s.contactId, reasonCode: 'titular_request' },
        {
          monotonicNow: fakeNow,
          afterPreRead: async (attempt) => {
            if (attempt === 1) {
              // Divergência roteirizada: novo canal após a pré-leitura.
              await withOrg(ctx.organizationId, async (c) => {
                await c.query(
                  `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
                   values ($1, $2, 'email', 'novo@x.com')`,
                  [ctx.organizationId, s.contactId],
                );
              });
            }
          },
        },
      ),
    ).rejects.toBeInstanceOf(ErasureTimeoutError);
    await withOrg(ctx.organizationId, async (c) => {
      // A 2ª tentativa nunca rodou: o canal da divergência continua lá e
      // nada foi apagado.
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(1);
      expect(await count(c, `select count(*)::int n from app.contact_channels`, [])).toBe(2);
      expect(await count(c, `select count(*)::int n from app.suppression_entries`, [])).toBe(0);
    });
  });
});

describe("garantia D12: só reason='erasure' satisfaz a supressão (correção PR #22)", () => {
  interface BlockRow {
    id: string;
    reason: string;
    effect: string;
    hasSuccessor: boolean;
  }

  /** Linhas de supressão da identidade de e-mail, em ordem de criação. */
  async function blocksForEmail(orgId: string, email: string): Promise<BlockRow[]> {
    // O keyring de teste é sempre não-nulo (parse com ambas as chaves).
    const hmac = suppressionHmac(ring!, orgId, 'email', email, 'v1').toString('hex');
    return withOrg(orgId, async (c) => {
      const { rows } = await c.query<BlockRow>(
        `select e.id, e.reason, e.effect,
                exists (select 1 from app.suppression_entries s where s.supersedes_id = e.id) as "hasSuccessor"
           from app.suppression_entries e
          where e.organization_id = $1 and e.value_kind = 'email'
            and encode(e.value_hmac, 'hex') = $2
          order by e.created_at`,
        [orgId, hmac],
      );
      return rows;
    });
  }

  async function seedForeignBlock(orgId: string, email: string, reason: 'opt_out' | 'legal') {
    return createSuppressionBlockSystem(workerDb, orgId, ring, {
      valueKind: 'email',
      value: email,
      channel: 'all',
      purpose: 'all',
      reason,
      source: 'manual',
      scopeJustification: `Block ${reason} de teste (alcance total).`,
    });
  }

  async function seedErasureBlock(orgId: string, email: string) {
    return createSuppressionBlockSystem(workerDb, orgId, ring, {
      valueKind: 'email',
      value: email,
      channel: 'all',
      purpose: 'all',
      reason: 'erasure',
      source: 'contact_erasure',
      scopeJustification: 'Exclusão de contato (D12): alcance total do identificador.',
    });
  }

  const vigenteErasure = (rows: BlockRow[]) =>
    rows.filter((r) => r.effect === 'block' && r.reason === 'erasure' && !r.hasSuccessor);
  const vigenteForeign = (rows: BlockRow[]) =>
    rows.filter((r) => r.effect === 'block' && r.reason !== 'erasure' && !r.hasSuccessor);

  it('somente opt_out vigente: D12 cria block erasure; opt_out intacto; exclusão atômica', async () => {
    const { ctx } = await makeOrg();
    const email = `d12-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    const foreign = await seedForeignBlock(ctx.organizationId, email, 'opt_out');
    const outcome = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(outcome.status).toBe('erased');
    if (outcome.status === 'erased') expect(outcome.suppressionsEnsured).toBe(1);
    const rows = await blocksForEmail(ctx.organizationId, email);
    expect(vigenteErasure(rows)).toHaveLength(1);
    expect(vigenteForeign(rows)).toHaveLength(1);
    expect(vigenteForeign(rows)[0]!.id).toBe(foreign.entryId);
    // Regressão: exclusão atômica — contato e staging sumiram, auditoria presente.
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int as n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int as n from app.import_rows where import_job_id = $1`, [
          s.jobId,
        ]),
      ).toBe(0);
      expect(
        await count(
          c,
          `select count(*)::int as n from app.audit_log where action = 'contact.erased' and entity_id = $1`,
          [s.contactId],
        ),
      ).toBe(1);
    });
  });

  it('somente legal vigente: D12 cria block erasure; legal intacto', async () => {
    const { ctx } = await makeOrg();
    const email = `d12-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    const foreign = await seedForeignBlock(ctx.organizationId, email, 'legal');
    const outcome = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(outcome.status).toBe('erased');
    const rows = await blocksForEmail(ctx.organizationId, email);
    expect(vigenteErasure(rows)).toHaveLength(1);
    expect(vigenteForeign(rows)).toHaveLength(1);
    expect(vigenteForeign(rows)[0]!.id).toBe(foreign.entryId);
  });

  it('erasure vigente: D12 reutiliza sem duplicar', async () => {
    const { ctx } = await makeOrg();
    const email = `d12-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    const own = await seedErasureBlock(ctx.organizationId, email);
    const outcome = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(outcome.status).toBe('erased');
    if (outcome.status === 'erased') expect(outcome.suppressionsEnsured).toBe(1);
    const rows = await blocksForEmail(ctx.organizationId, email);
    expect(rows).toHaveLength(1);
    expect(vigenteErasure(rows)).toHaveLength(1);
    expect(vigenteErasure(rows)[0]!.id).toBe(own.entryId);
  });

  it('erasure e opt_out vigentes: ambos permanecem intactos', async () => {
    const { ctx } = await makeOrg();
    const email = `d12-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    const foreign = await seedForeignBlock(ctx.organizationId, email, 'opt_out');
    const own = await seedErasureBlock(ctx.organizationId, email);
    const outcome = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(outcome.status).toBe('erased');
    const rows = await blocksForEmail(ctx.organizationId, email);
    expect(rows).toHaveLength(2);
    expect(vigenteErasure(rows)).toHaveLength(1);
    expect(vigenteErasure(rows)[0]!.id).toBe(own.entryId);
    expect(vigenteForeign(rows)).toHaveLength(1);
    expect(vigenteForeign(rows)[0]!.id).toBe(foreign.entryId);
  });

  it('release de erasure proibido — D12 reutiliza o block vigente', async () => {
    const { ctx } = await makeOrg();
    const email = `d12-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    const old = await seedErasureBlock(ctx.organizationId, email);
    await expect(
      releaseSuppressionBlock(webDb, ctx, old.entryId, 'liberação de teste', {
        reauthenticatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const outcome = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(outcome.status).toBe('erased');
    const rows = await blocksForEmail(ctx.organizationId, email);
    // Só o block original, ainda vigente e sem sucessor.
    expect(rows).toHaveLength(1);
    const vigente = vigenteErasure(rows);
    expect(vigente).toHaveLength(1);
    expect(vigente[0]!.id).toBe(old.entryId);
    expect(rows[0]!.hasSuccessor).toBe(false);
  });
});

describe('Etapa 2.7c-3b — W1/S1: intenções de expurgo + tentativa síncrona', () => {
  interface IntentRow {
    importJobId: string;
    source: string;
    status: string;
    stagingRowsMatched: number;
    filesPresent: number;
    inconclusive: boolean;
  }

  async function intentsFor(orgId: string, contactId: string): Promise<IntentRow[]> {
    return withOrg(orgId, async (c) => {
      const { rows } = await c.query<IntentRow>(
        `select import_job_id as "importJobId", source, status,
                staging_rows_matched as "stagingRowsMatched",
                files_present as "filesPresent", inconclusive
           from app.file_purge_intents
          where erased_contact_id = $1
          order by import_job_id`,
        [contactId],
      );
      return rows;
    });
  }

  async function completeJob(orgId: string, jobId: string): Promise<void> {
    await withOrg(orgId, async (c) => {
      // O CHECK import_jobs_sha_after_upload exige file_sha256 fora de
      // 'uploading'/'canceled'/'failed': hash fictício de teste.
      await c.query(
        `update app.import_jobs
            set status = 'completed', completed_at = now(),
                file_sha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
          where id = $1`,
        [jobId],
      );
    });
  }

  async function insertFilePart(orgId: string, jobId: string): Promise<void> {
    await withOrg(orgId, async (c) => {
      await c.query(
        `insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
         values ($1, $2, 1, '\\x0102030405', 5)`,
        [orgId, jobId],
      );
    });
  }

  async function setJobMappingProfile(
    orgId: string,
    jobId: string,
    sourceId: string,
    columnMap: Record<string, unknown>,
  ): Promise<void> {
    await withOrg(orgId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `insert into app.mapping_profiles (organization_id, data_source_id, kind, name, column_map)
         values ($1, $2, 'contacts', 'perfil-teste-w1', $3) returning id`,
        [orgId, sourceId, JSON.stringify(columnMap)],
      );
      await c.query(`update app.import_jobs set mapping_profile_id = $1 where id = $2`, [
        rows[0]!.id,
        jobId,
      ]);
    });
  }

  it('F1: intenção durável na mesma transação; job não terminal fica pending; sem intenção quando não apaga', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    if (out.status !== 'erased') throw new Error('unreachable');
    expect(out.filePurge).toBe('pending');
    // Job 'uploading' (não terminal): S1 não tenta; intenção fica pending.
    const intents = await intentsFor(ctx.organizationId, s.contactId);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      importJobId: s.jobId,
      source: 'erasure',
      status: 'pending',
      stagingRowsMatched: 2,
      filesPresent: 0,
      inconclusive: false,
    });
    // D12 apagou o staging; o job permanece.
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.import_rows where import_job_id = $1`, [
          s.jobId,
        ]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.import_jobs where id = $1`, [s.jobId]),
      ).toBe(1);
    });
    // Segunda chamada: contact_not_found ⇒ nenhuma intenção nova.
    const out2 = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out2.status).toBe('contact_not_found');
    expect(await intentsFor(ctx.organizationId, s.contactId)).toHaveLength(1);
  });

  it('F2: passo 1 em TS casa raw normalizado (e-mail com caixa/espaços, telefone sem formato E.164)', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const phone = '+5511987654321';
    const s = await seedPerson(ctx.organizationId, { ctx, email, whatsapp: phone });
    await setJobMappingProfile(ctx.organizationId, s.jobId, s.sourceId, {
      fields: { email: 'E-mail', phone: 'Telefone' },
    });
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
         values ($1, $2, 10, $3, null, 'pending')`,
        [ctx.organizationId, s.jobId, JSON.stringify({ 'E-mail': `  ${email.toUpperCase()} ` })],
      );
      await c.query(
        `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
         values ($1, $2, 11, '{"Telefone":"(11) 98765-4321"}'::jsonb, null, 'pending')`,
        [ctx.organizationId, s.jobId],
      );
    });
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    // 2 linhas do seed (passo 0) + 2 linhas só em raw (passo 1 em TS).
    const intents = await intentsFor(ctx.organizationId, s.contactId);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.stagingRowsMatched).toBe(4);
  });

  it('F2: rede SQL casa linha inserida após a pré-leitura (hook afterPreRead)', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    await setJobMappingProfile(ctx.organizationId, s.jobId, s.sourceId, {
      fields: { email: 'E-mail' },
    });
    let inserted = false;
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      {
        afterPreRead: async () => {
          if (inserted) return;
          inserted = true;
          await withOrg(ctx.organizationId, async (c) => {
            await c.query(
              `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
               values ($1, $2, 10, $3, null, 'pending')`,
              [ctx.organizationId, s.jobId, JSON.stringify({ 'E-mail': email })],
            );
          });
        },
      },
    );
    expect(out.status).toBe('erased');
    // 2 linhas do seed (passo 0) + 1 linha pós-pré-leitura (rede SQL).
    const intents = await intentsFor(ctx.organizationId, s.contactId);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.stagingRowsMatched).toBe(3);
  });

  it('F2: job com linha inconclusiva não casada ⇒ intenção inconclusive; agregado inconclusive após S1', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    await withOrg(ctx.organizationId, async (c) => {
      await c.query(
        `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status, errors)
         values ($1, $2, 10, '{}'::jsonb, null, 'pending', '[{"code":"invalid_email"}]'::jsonb)`,
        [ctx.organizationId, s.jobId],
      );
    });
    await completeJob(ctx.organizationId, s.jobId);
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    if (out.status !== 'erased') throw new Error('unreachable');
    const intents = await intentsFor(ctx.organizationId, s.contactId);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe('completed');
    expect(intents[0]!.inconclusive).toBe(true);
    expect(out.filePurge).toBe('inconclusive');
  });

  it('F3: job terminal é expurgado por S1 — agregado completed, arquivos apagados, evento V4 registrado', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    await insertFilePart(ctx.organizationId, s.jobId);
    await completeJob(ctx.organizationId, s.jobId);
    const out = await eraseContact(webDb, ctx, ring, {
      contactId: s.contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    if (out.status !== 'erased') throw new Error('unreachable');
    expect(out.filePurge).toBe('completed');
    const intents = await intentsFor(ctx.organizationId, s.contactId);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe('completed');
    expect(intents[0]!.filesPresent).toBe(1);
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.import_files where import_job_id = $1`, [
          s.jobId,
        ]),
      ).toBe(0);
      expect(
        await count(c, `select count(*)::int n from app.import_rows where import_job_id = $1`, [
          s.jobId,
        ]),
      ).toBe(0);
      const { rows } = await c.query<{ metadata: Record<string, unknown> }>(
        `select metadata from app.audit_log
          where organization_id = $1 and action = 'import.erasure_purged' and entity_id = $2`,
        [ctx.organizationId, s.jobId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.metadata).toMatchObject({
        filesDeleted: 1,
        // D12 já apagou as 2 linhas de staging na mesma transação da
        // exclusão; F1 só encontrou o arquivo (rowsDeleted 0).
        rowsDeleted: 0,
        intentsCompleted: 1,
        intentsNotApplicable: 0,
      });
      expect(rows[0]!.metadata['preserved']).toContain('import_jobs');
      expect(typeof rows[0]!.metadata['justification']).toBe('string');
    });
  });

  it('F3: sem staging ⇒ nenhuma intenção e agregado not_applicable', async () => {
    const { ctx } = await makeOrg();
    const contactId = await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `insert into app.contacts (organization_id, full_name, universe)
         values ($1, 'Sem Staging', 'lead') returning id`,
        [ctx.organizationId],
      );
      return rows[0]!.id;
    });
    const out = await eraseContact(webDb, ctx, ring, {
      contactId,
      reasonCode: 'titular_request',
    });
    expect(out.status).toBe('erased');
    if (out.status !== 'erased') throw new Error('unreachable');
    expect(out.filePurge).toBe('not_applicable');
    expect(await intentsFor(ctx.organizationId, contactId)).toHaveLength(0);

    // Isolamento entre arquivos (PR #27, G-21/G-22): a exclusão acima deixa
    // um evento `contact.erased` numa org SEM job. Esse evento é resíduo
    // entre arquivos: o `coverDanglingErasedEvents` do monitor só consegue
    // cobri-lo se a org tiver um job (o `join lateral` busca o job mais
    // recente para criar a intenção), e sem cobertura a M7 entra em
    // `breach` quando o monitor roda depois deste arquivo.
    //
    // Por que um job vazio, e não apagar o evento ou criar a intenção
    // direto: o evento NÃO pode ser apagado (`app.audit_log` é append-only
    // — FORCE RLS, só policies de SELECT/INSERT, e o migrador não tem
    // BYPASSRLS); e a intenção exige um `import_job_id` real (NOT NULL +
    // FK composta para `app.import_jobs`). Qualquer intenção criada aqui
    // seria apagada pelo TRUNCATE do setup antes do monitor rodar — só o
    // job sobrevive, porque nada o trunca.
    //
    // O job é criado DEPOIS das asserções acima, então não altera nada do
    // que a F3 afirma (nenhuma intenção, agregado `not_applicable`): ele
    // não tem nenhuma linha/arquivo do contato, e `preReadPurgeJobs` só
    // cria intenção para job com staging casado. Não é staging — o contato
    // continua sem nenhuma linha ou arquivo em qualquer job.
    await withMember(webDb, ctx, async (tx) => {
      const src = await tx.execute<{ id: string }>(sql`
        insert into app.data_sources (organization_id, type, name, created_by)
        values (${ctx.organizationId}, 'csv', ${`Fonte ${randomUUID().slice(0, 8)}`}, ${ctx.userId})
        returning id`);
      await tx.execute(sql`
        insert into app.import_jobs (organization_id, data_source_id, kind, status, created_by)
        values (${ctx.organizationId}, ${src.rows[0]!.id}, 'contacts', 'uploading', ${ctx.userId})`);
    });
  });

  it('F4: orçamento S1 zerado ⇒ nenhuma tentativa; intenção fica pending e agregado é pending', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    await completeJob(ctx.organizationId, s.jobId);
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      {
        s1LimitsOverride: {
          totalBudgetMs: 0,
          perJobStatementTimeoutMs: 10_000,
          maxJobsPerRequest: 10,
        },
      },
    );
    expect(out.status).toBe('erased');
    if (out.status !== 'erased') throw new Error('unreachable');
    expect(out.filePurge).toBe('pending');
    const intents = await intentsFor(ctx.organizationId, s.contactId);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe('pending');
  });

  it('F4: statement_timeout de S1 deixa a intenção pending (job travado por outra transação)', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    await completeJob(ctx.organizationId, s.jobId);
    // Exclusão com S1 desativado pelo orçamento: a intenção fica pending.
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      {
        s1LimitsOverride: {
          totalBudgetMs: 0,
          perJobStatementTimeoutMs: 10_000,
          maxJobsPerRequest: 10,
        },
      },
    );
    expect(out.status).toBe('erased');
    expect((await intentsFor(ctx.organizationId, s.contactId))[0]!.status).toBe('pending');
    // Trava a linha do job em outra transação: F1 (FOR UPDATE) bloqueia
    // até o statement_timeout e a intenção fica pending.
    const holder = await migrator.connect();
    try {
      await holder.query('begin');
      await holder.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      await holder.query(`select * from app.import_jobs where id = $1 for update`, [s.jobId]);
      const result = await attemptSynchronousFilePurge(webDb, ctx, s.contactId, {
        totalBudgetMs: 10_000,
        perJobStatementTimeoutMs: 500,
        maxJobsPerRequest: 10,
      });
      expect(result.attempted).toBe(1);
      expect(result.purged).toHaveLength(0);
      expect(result.leftPending).toBe(1);
      const intents = await intentsFor(ctx.organizationId, s.contactId);
      expect(intents).toHaveLength(1);
      expect(intents[0]!.status).toBe('pending');
    } finally {
      await holder.query('rollback').catch(() => null);
      holder.release();
    }
    // Sem a trava, a mesma chamada expurga.
    const result2 = await attemptSynchronousFilePurge(webDb, ctx, s.contactId);
    expect(result2.purged).toHaveLength(1);
    expect(result2.eventsRecorded).toBe(1);
    expect(await computeFilePurgeAggregate(webDb, ctx, s.contactId)).toBe('completed');
  });

  it('R6: queda simulada entre D12 e S1 — intenções pending; S1 posterior completa o expurgo', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    await insertFilePart(ctx.organizationId, s.jobId);
    await completeJob(ctx.organizationId, s.jobId);
    // SLOP-04c: proxy de banco falha exclusivamente a primeira leitura
    // de candidatos do S1 (erro sem código) — o INSERT de intenções do
    // D12 não é interceptado e a queda entre D12 e S1 é preservada.
    const failing = dbFailingQueries(webDb, [failFirstS1CandidateRead('crash simulado')]);
    await expect(
      eraseContact(failing.db, ctx, ring, {
        contactId: s.contactId,
        reasonCode: 'titular_request',
      }),
    ).rejects.toThrow('crash simulado');
    expect(failing.failures()).toBe(1);
    // A exclusão foi commitada e as intenções ficaram pending.
    await withOrg(ctx.organizationId, async (c) => {
      expect(
        await count(c, `select count(*)::int n from app.contacts where id = $1`, [s.contactId]),
      ).toBe(0);
    });
    expect(await intentsFor(ctx.organizationId, s.contactId)).toHaveLength(1);
    expect((await intentsFor(ctx.organizationId, s.contactId))[0]!.status).toBe('pending');
    // S1 posterior (reconciliador/retentativa) completa.
    const result = await attemptSynchronousFilePurge(webDb, ctx, s.contactId);
    expect(result.purged).toHaveLength(1);
    expect(await computeFilePurgeAggregate(webDb, ctx, s.contactId)).toBe('completed');
  });

  it('SLOP-04c discriminante: COMMIT do D12 visível por outra conexão antes da falha do S1', async () => {
    const { ctx } = await makeOrg();
    const email = `w1-${randomUUID()}@x.test`;
    const s = await seedPerson(ctx.organizationId, { ctx, email });
    await insertFilePart(ctx.organizationId, s.jobId);
    await completeJob(ctx.organizationId, s.jobId);
    // No instante da falha do S1, outra conexão (migrador) já enxerga o
    // contato apagado e a intenção pending: prova de que o D12 commitou
    // ANTES da falha — se a interceptação atingisse o INSERT de
    // intenções ou qualquer ponto pré-COMMIT, nada disso seria visível.
    let observed: { contacts: number; intentsPending: number } | null = null;
    const failing = dbFailingQueries(webDb, [
      failFirstS1CandidateRead('crash simulado', async () => {
        observed = await withOrg(ctx.organizationId, async (c) => ({
          contacts: await count(c, `select count(*)::int n from app.contacts where id = $1`, [
            s.contactId,
          ]),
          intentsPending: await count(
            c,
            `select count(*)::int n from app.file_purge_intents where status = 'pending'`,
            [],
          ),
        }));
      }),
    ]);
    await expect(
      eraseContact(failing.db, ctx, ring, {
        contactId: s.contactId,
        reasonCode: 'titular_request',
      }),
    ).rejects.toThrow('crash simulado');
    expect(failing.failures()).toBe(1);
    expect(observed).toEqual({ contacts: 0, intentsPending: 1 });
  });

  it('L-2 (SLOP-02.1): falha da consulta inicial do S1 síncrono propaga, sem resumo', async () => {
    const { ctx } = await makeOrg();
    const infos: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      infos.push(String(args[0]));
    });
    try {
      // erased_contact_id inválido: a consulta inicial de candidatos falha
      // no Postgres (22P02) e o wrapper síncrono PROPAGA — diferente do
      // assíncrono, que engole. Sem hook novo: só o id inválido.
      const error = await attemptSynchronousFilePurge(webDb, ctx, 'não-uuid').then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      // SQLSTATE 22P02 (invalid_text_representation) na cadeia de cause.
      let code: unknown;
      for (let cur: unknown = error; cur instanceof Error; cur = cur.cause) {
        if ('code' in cur && typeof cur.code === 'string') {
          code = cur.code;
          break;
        }
      }
      expect(code).toBe('22P02');
    } finally {
      spy.mockRestore();
    }
    expect(infos.some((line) => line.includes('erasure.synchronous_purge'))).toBe(false);
  });

  it('listas de colunas de identidade espelham o catálogo da ingestão (deriva é detectada)', () => {
    expect([...IDENTITY_COLUMNS_BY_KIND.email].sort()).toEqual(
      [...CONTACT_IDENTITY_FIELDS, 'contact_email']
        .filter((f) => f === 'email' || f === 'email_secondary' || f === 'contact_email')
        .sort(),
    );
    expect([...IDENTITY_COLUMNS_BY_KIND.phone].sort()).toEqual(
      [...CONTACT_IDENTITY_FIELDS, ...ACTIVITY_IDENTITY_FIELDS]
        .filter(
          (f) =>
            f === 'phone' || f === 'phone_secondary' || f === 'whatsapp' || f === 'contact_phone',
        )
        .sort(),
    );
    expect([...IDENTITY_COLUMNS_BY_KIND.external].sort()).toEqual(
      [...CONTACT_IDENTITY_FIELDS, ...ACTIVITY_IDENTITY_FIELDS]
        .filter((f) => f === 'external_id' || f === 'contact_external_id')
        .sort(),
    );
  });
});
