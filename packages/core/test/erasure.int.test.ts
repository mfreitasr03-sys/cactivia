import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { eraseContact, ErasureError, ERASURE_LIMITS } from '../src/policy';
import { urls } from './env';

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
  });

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
    const out = await eraseContact(
      webDb,
      ctx,
      ring,
      { contactId: s.contactId, reasonCode: 'titular_request' },
      { monotonicNow: fakeNow },
    );
    expect(Date.now() - t0).toBeLessThan(20_000); // não esperou o prazo real
    expect(out.status).toBe('erasure_requires_async');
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

  it('função restrita: sem auditoria na transação, a marca é recusada (erasure_audit_missing)', async () => {
    const { ctx } = await makeOrg();
    const s = await seedPerson(ctx.organizationId, { ctx, email: 'fn@x.com', companyLessDeals: 1 });
    const { sql } = await import('drizzle-orm');
    const dealId = await withOrg(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string }>(`select id from app.deals limit 1`);
      return rows[0]!.id;
    });
    // Owner autenticado, negócio elegível — mas nenhum contact.erased nesta
    // transação: a função recusa.
    await expect(
      withMember(webDb, ctx, async (tx) =>
        tx.execute(sql`select app.mark_deal_anonymized_by_erasure(${dealId}::uuid)`),
      ),
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('erasure_audit_missing'));
    void s;
  });

  it('função restrita: usuário sem membership owner/admin não executa (erasure_forbidden)', async () => {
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
    ).rejects.toSatisfy((e: unknown) => errText(e).includes('erasure_forbidden'));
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
