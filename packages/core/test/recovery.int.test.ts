import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  createSuppressionBlockSystem,
  evaluateContactEligibility,
  evaluateEligibilityBatchInTx,
} from '../src/policy';
import {
  RecoveryError,
  calculateRecoveryList,
  createRecoveryList,
  getRecoveryCandidate,
  getRecoveryList,
  listRecoveryLists,
} from '../src/recovery';
import { urls } from './env';

/**
 * Etapa 2.9 ponta a ponta: lista em rascunho, candidatos únicos, elegível
 * ordenado com fatores, bloqueado/inelegível/unknown sem nota, recálculo
 * idempotente e após revogação, isolamento, papéis, cascata, auditoria e
 * equivalência lote × individual da elegibilidade (risco R5).
 */

const webDb = createDatabase(urls.app, 'test-core-recovery-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-core-recovery-worker');
const migrator = new pg.Pool({ connectionString: urls.migrator });
const ring = parseSuppressionKeyring(`v1:${Buffer.alloc(32, 41).toString('base64')}`, 'v1');
const AS_OF = new Date('2026-12-12T12:00:00.000Z');
const P = 'commercial_reactivation';

let seq = 0;
async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `recovery-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Recovery ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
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

interface SeedOpts {
  name: string;
  universe?: 'customer' | 'lead';
  hasSensitiveData?: boolean;
  channels?: { channel: string; value: string; permission?: 'granted' | 'revoked' | 'expired' }[];
  deal?: { amount: string; currency: string; stage: string; status: string };
  events?: { type: string; direction: string; occurredAt: string }[];
}

async function seedContact(orgId: string, opts: SeedOpts): Promise<string> {
  return withOrgSql(orgId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe, has_sensitive_data)
       values ($1, $2, $3, $4) returning id`,
      [orgId, opts.name, opts.universe ?? 'lead', opts.hasSensitiveData ?? false],
    );
    const contactId = ct[0]!.id;
    for (const ch of opts.channels ?? []) {
      const { rows } = await c.query<{ id: string }>(
        `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
         values ($1, $2, $3, $4) returning id`,
        [orgId, contactId, ch.channel, ch.value],
      );
      if (ch.permission) {
        await c.query(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
              source, evidence, captured_at, expires_at, revocation_source)
           values ($1, $2, $3, $4, 'consent', $5, 'csv_import',
                   '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z', $6, $7)`,
          [
            orgId,
            rows[0]!.id,
            ch.channel,
            P,
            ch.permission === 'expired' ? 'granted' : ch.permission,
            ch.permission === 'expired' ? '2026-02-01T00:00:00Z' : null,
            ch.permission === 'revoked' ? 'subscriber_request' : null,
          ],
        );
      }
    }
    if (opts.deal) {
      await c.query(
        `insert into app.deals
           (organization_id, contact_id, stage, status, amount, currency, product_names, opened_at)
         values ($1, $2, $3, $4, $5, $6, array['Plano Pro'], '2026-11-01T00:00:00Z')`,
        [orgId, contactId, opts.deal.stage, opts.deal.status, opts.deal.amount, opts.deal.currency],
      );
    }
    for (const e of opts.events ?? []) {
      await c.query(
        `insert into app.timeline_events
           (organization_id, contact_id, type, direction, occurred_at, sensitivity, source, dedup_key)
         values ($1, $2, $3, $4, $5, 'normal', 'csv_import', $6)`,
        [orgId, contactId, e.type, e.direction, e.occurredAt, randomUUID()],
      );
    }
    return contactId;
  });
}

afterAll(async () => {
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

describe('lista de reativação (2.9)', () => {
  it('monta: elegíveis ordenados com fatores, bloqueado/inelegível sem nota', async () => {
    const { ctx } = await makeOrg();
    const strong = await seedContact(ctx.organizationId, {
      name: 'Forte',
      channels: [{ channel: 'whatsapp', value: '+5511999990001', permission: 'granted' }],
      deal: { amount: '9000.00', currency: 'BRL', stage: 'proposal', status: 'open' },
      events: [
        { type: 'message', direction: 'inbound', occurredAt: '2026-11-20T00:00:00Z' },
        { type: 'proposal', direction: 'outbound', occurredAt: '2026-11-22T00:00:00Z' },
      ],
    });
    const weak = await seedContact(ctx.organizationId, {
      name: 'Fraco',
      channels: [{ channel: 'email', value: 'fraco@x.com', permission: 'granted' }],
    });
    const revoked = await seedContact(ctx.organizationId, {
      name: 'Revogado',
      channels: [{ channel: 'whatsapp', value: '+5511999990002', permission: 'revoked' }],
    });
    const noEvidence = await seedContact(ctx.organizationId, {
      name: 'Sem Evidência',
      channels: [{ channel: 'email', value: 'sem@x.com' }],
    });
    const suppressed = await seedContact(ctx.organizationId, {
      name: 'Suprimido',
      channels: [{ channel: 'whatsapp', value: '+5511999990003', permission: 'granted' }],
    });
    await createSuppressionBlockSystem(workerDb, ctx.organizationId, ring, {
      valueKind: 'phone',
      value: '+5511999990003',
      channel: 'whatsapp',
      purpose: P,
      reason: 'opt_out',
      source: 'manual',
    });
    const noChannel = await seedContact(ctx.organizationId, { name: 'Sem Canal' });
    // Outro universo não entra.
    await seedContact(ctx.organizationId, {
      name: 'Cliente Fora',
      universe: 'customer',
      channels: [{ channel: 'email', value: 'cliente@x.com', permission: 'granted' }],
    });

    const list = await createRecoveryList(webDb, ctx, {
      name: 'Leads parados',
      universe: 'lead',
      channels: ['whatsapp', 'email'],
    });
    expect(list.status).toBe('draft');
    expect(list.lastCalculatedAt).toBeNull();

    const summary = await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
    expect(summary.counts).toEqual({
      total: 6,
      eligible: 2,
      blocked: 2,
      ineligible: 2,
      unknown: 0,
    });

    const detail = await getRecoveryList(webDb, ctx, list.id);
    expect(detail.list.lastCalculatedAt).toBe(AS_OF.toISOString());
    expect(detail.list.calculationVersion).toContain('priority@1');
    const order = detail.candidates.map((c) => c.contactId);
    expect(order.slice(0, 2)).toEqual([strong, weak]);
    const byId = new Map(detail.candidates.map((c) => [c.contactId, c]));
    expect(byId.get(strong)!.priorityScore).toBeGreaterThan(byId.get(weak)!.priorityScore!);
    expect(byId.get(strong)!.chosenChannel).toBe('whatsapp');
    expect(byId.get(strong)!.chosenChannelMasked).toBe('••• 0001');
    expect(byId.get(strong)!.priorityFactors!.length).toBeGreaterThan(0);
    for (const id of [revoked, noEvidence, suppressed, noChannel]) {
      expect(byId.get(id)!.priorityScore).toBeNull();
      expect(byId.get(id)!.priorityFactors).toBeNull();
      expect(byId.get(id)!.chosenChannel).toBeNull();
    }
    expect(byId.get(revoked)).toMatchObject({
      eligibilityResult: 'blocked',
      eligibilityReason: 'permission_revoked',
    });
    expect(byId.get(suppressed)).toMatchObject({
      eligibilityResult: 'blocked',
      eligibilityReason: 'suppressed',
    });
    expect(byId.get(noEvidence)).toMatchObject({
      eligibilityResult: 'ineligible',
      eligibilityReason: 'no_evidence',
    });
    expect(byId.get(noChannel)).toMatchObject({
      eligibilityResult: 'ineligible',
      eligibilityReason: 'no_channel',
    });

    // Detalhe do candidato: refs por destino + pacote do snapshot.
    const candidate = await getRecoveryCandidate(webDb, ctx, list.id, strong);
    expect(candidate.eligibilityRefs).toHaveLength(1);
    expect(candidate.contextPackage?.engineVersion).toBe('context@1.1.1');
    expect(candidate.contextPackage?.inferences).toEqual([]);
  });

  it('sensível não muda score nem ordem; só revisão humana e teto de estratégia', async () => {
    const { ctx } = await makeOrg();
    const plain = await seedContact(ctx.organizationId, {
      name: 'Igual A',
      channels: [{ channel: 'email', value: 'a@x.com', permission: 'granted' }],
      events: [{ type: 'message', direction: 'inbound', occurredAt: '2026-11-20T00:00:00Z' }],
    });
    const sensitive = await seedContact(ctx.organizationId, {
      name: 'Igual B',
      hasSensitiveData: true,
      channels: [{ channel: 'email', value: 'b@x.com', permission: 'granted' }],
      events: [{ type: 'message', direction: 'inbound', occurredAt: '2026-11-20T00:00:00Z' }],
    });
    const list = await createRecoveryList(webDb, ctx, {
      name: 'Sensível',
      universe: 'lead',
      channels: ['email'],
    });
    await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
    const detail = await getRecoveryList(webDb, ctx, list.id);
    const byId = new Map(detail.candidates.map((c) => [c.contactId, c]));
    expect(byId.get(sensitive)!.priorityScore).toBe(byId.get(plain)!.priorityScore);
    expect(byId.get(sensitive)!.priorityFactors).toEqual(byId.get(plain)!.priorityFactors);
    expect(byId.get(sensitive)!.requiresHumanReview).toBe(true);
    expect(byId.get(plain)!.requiresHumanReview).toBe(false);
  });

  it('recalcular é idempotente; revogação move elegível para bloqueado e apaga a nota', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Muda',
      channels: [{ channel: 'email', value: 'muda@x.com', permission: 'granted' }],
    });
    const list = await createRecoveryList(webDb, ctx, {
      name: 'Recálculo',
      universe: 'lead',
      channels: ['email'],
    });
    await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
    const first = await getRecoveryList(webDb, ctx, list.id);
    await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
    const second = await getRecoveryList(webDb, ctx, list.id);
    expect(second.candidates).toHaveLength(1);
    expect(second.candidates[0]!.candidateId).toBe(first.candidates[0]!.candidateId);
    expect(second.candidates[0]!.priorityScore).toBe(first.candidates[0]!.priorityScore);
    expect(second.candidates[0]!.contextSnapshotId).toBe(first.candidates[0]!.contextSnapshotId);

    // Revoga: nova linha na cadeia substituindo a cauda.
    await withOrgSql(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string; contact_channel_id: string }>(
        `select p.id, p.contact_channel_id from app.communication_permissions p
          where p.purpose = $1
            and not exists (select 1 from app.communication_permissions s
                             where s.supersedes_id = p.id)`,
        [P],
      );
      await c.query(
        `insert into app.communication_permissions
           (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
            source, evidence, captured_at, revocation_source, supersedes_id)
         values ($1, $2, 'email', $3, 'consent', 'revoked', 'manual',
                 '{"kind":"manual"}'::jsonb, '2026-12-01T00:00:00Z',
                 'subscriber_request', $4)`,
        [ctx.organizationId, rows[0]!.contact_channel_id, P, rows[0]!.id],
      );
    });
    const summary = await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
    expect(summary.counts).toMatchObject({ eligible: 0, blocked: 1 });
    const after = await getRecoveryList(webDb, ctx, list.id);
    expect(after.candidates[0]).toMatchObject({
      contactId,
      eligibilityResult: 'blocked',
      priorityScore: null,
      priorityFactors: null,
    });
  });

  it('sem keyring tudo unknown sem nota; isolamento e papéis', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    await seedContact(a.ctx.organizationId, {
      name: 'A',
      channels: [{ channel: 'email', value: 'a@x.com', permission: 'granted' }],
    });
    const list = await createRecoveryList(webDb, a.ctx, {
      name: 'Isolada',
      universe: 'lead',
      channels: ['email'],
    });
    const summary = await calculateRecoveryList(webDb, a.ctx, null, list.id, { asOf: AS_OF });
    expect(summary.counts).toMatchObject({ eligible: 0, unknown: 1 });
    const detail = await getRecoveryList(webDb, a.ctx, list.id);
    expect(detail.candidates[0]).toMatchObject({
      eligibilityResult: 'unknown',
      eligibilityReason: 'keyring_unavailable',
      priorityScore: null,
    });

    // Outra organização não vê nem calcula a lista.
    await expect(getRecoveryList(webDb, b.ctx, list.id)).rejects.toMatchObject({
      code: 'list_not_found',
    });
    expect(await listRecoveryLists(webDb, b.ctx)).toEqual([]);

    // Viewer lê, mas não cria nem recalcula.
    const viewerId = randomUUID();
    await withOrgSql(a.ctx.organizationId, async (c) => {
      await c.query(
        `insert into app.memberships (organization_id, user_id, email, role, status)
         values ($1, $2, $3, 'viewer', 'active')`,
        [a.ctx.organizationId, viewerId, `viewer-${viewerId}@x.test`],
      );
    });
    const viewerCtx = { organizationId: a.ctx.organizationId, userId: viewerId };
    expect((await listRecoveryLists(webDb, viewerCtx)).length).toBe(1);
    await expect(
      createRecoveryList(webDb, viewerCtx, { name: 'X', universe: 'lead', channels: ['email'] }),
    ).rejects.toBeInstanceOf(RecoveryError);
    await expect(
      calculateRecoveryList(webDb, viewerCtx, ring, list.id, { asOf: AS_OF }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('CHECK do banco: nota em não elegível é recusada; cascata na exclusão do contato', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedContact(ctx.organizationId, {
      name: 'Cascata',
      channels: [{ channel: 'email', value: 'cascata@x.com', permission: 'granted' }],
    });
    const list = await createRecoveryList(webDb, ctx, {
      name: 'Cascata',
      universe: 'lead',
      channels: ['email'],
    });
    await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
    await expect(
      withOrgSql(ctx.organizationId, async (c) => {
        await c.query(
          `update app.recovery_candidates
              set eligibility_result = 'blocked' where list_id = $1`,
          [list.id],
        );
      }),
    ).rejects.toThrow();
    await withOrgSql(ctx.organizationId, async (c) => {
      await c.query(`delete from app.contacts where id = $1`, [contactId]);
      const { rows } = await c.query<{ n: number }>(
        `select count(*)::int as n from app.recovery_candidates where list_id = $1`,
        [list.id],
      );
      expect(rows[0]!.n).toBe(0);
    });
    // Auditoria de criação e cálculo sem dados pessoais.
    await withOrgSql(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ action: string; metadata: unknown }>(
        `select action, metadata from app.audit_log
          where entity_id = $1 order by created_at`,
        [list.id],
      );
      expect(rows.map((r) => r.action)).toEqual([
        'recovery_list.created',
        'recovery_list.calculated',
      ]);
      expect(JSON.stringify(rows)).not.toContain('cascata@x.com');
    });
  });

  it('canal escolhido apagado remove o candidato; destino/snapshot de outro contato é recusado', async () => {
    const { ctx } = await makeOrg();
    const a = await seedContact(ctx.organizationId, {
      name: 'Alvo A',
      channels: [{ channel: 'email', value: 'alvo-a@x.com', permission: 'granted' }],
    });
    const b = await seedContact(ctx.organizationId, {
      name: 'Alvo B',
      channels: [{ channel: 'email', value: 'alvo-b@x.com', permission: 'granted' }],
    });
    const list = await createRecoveryList(webDb, ctx, {
      name: 'FKs',
      universe: 'lead',
      channels: ['email'],
    });
    await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });

    // INSERT direto apontando para canal/snapshot de outra pessoa da mesma
    // organização: recusado por construção (FK inclui contact_id).
    const other = await createRecoveryList(webDb, ctx, {
      name: 'FKs 2',
      universe: 'lead',
      channels: ['email'],
    });
    await withOrgSql(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{
        contact_id: string;
        chosen_channel_id: string;
        context_snapshot_id: string;
      }>(
        `select contact_id, chosen_channel_id, context_snapshot_id
           from app.recovery_candidates where list_id = $1`,
        [list.id],
      );
      const rowA = rows.find((r) => r.contact_id === a)!;
      const rowB = rows.find((r) => r.contact_id === b)!;
      await expect(
        c.query(
          `insert into app.recovery_candidates
             (organization_id, list_id, contact_id, eligibility_result,
              eligibility_reason, chosen_channel_id, chosen_channel,
              priority_score, priority_factors, priority_version, evaluated_at)
           values ($1, $2, $3, 'eligible', 'permission_granted', $4, 'email',
                   10, '[]'::jsonb, 'priority@1', now())`,
          [ctx.organizationId, other.id, a, rowB.chosen_channel_id],
        ),
      ).rejects.toThrow();
      await expect(
        c.query(
          `insert into app.recovery_candidates
             (organization_id, list_id, contact_id, eligibility_result,
              eligibility_reason, context_snapshot_id, evaluated_at)
           values ($1, $2, $3, 'ineligible', 'no_evidence', $4, now())`,
          [ctx.organizationId, other.id, a, rowB.context_snapshot_id],
        ),
      ).rejects.toThrow();
      expect(rowA.chosen_channel_id).not.toBe(rowB.chosen_channel_id);
    });

    // Exclusão assíncrona (2.7c-5) apaga canais em lotes antes do contato:
    // apagar o canal escolhido remove a foto do candidato, sem travar e
    // sem apagar o contato; o outro candidato fica.
    await withOrgSql(ctx.organizationId, async (c) => {
      await c.query(`delete from app.contact_channels where contact_id = $1`, [a]);
      const { rows } = await c.query<{ contact_id: string }>(
        `select contact_id from app.recovery_candidates where list_id = $1`,
        [list.id],
      );
      expect(rows.map((r) => r.contact_id)).toEqual([b]);
      const { rows: contacts } = await c.query<{ n: number }>(
        `select count(*)::int as n from app.contacts where id = $1`,
        [a],
      );
      expect(contacts[0]!.n).toBe(1);
    });
  });

  it('equivalência lote × individual da elegibilidade (R5)', async () => {
    const { ctx } = await makeOrg();
    const cases: {
      channel: string;
      value: string;
      permission?: 'granted' | 'revoked' | 'expired';
    }[] = [
      { channel: 'email', value: 'ok@x.com', permission: 'granted' },
      { channel: 'email', value: 'sem@x.com' },
      { channel: 'whatsapp', value: '+5511999990010', permission: 'revoked' },
      { channel: 'email', value: 'exp@x.com', permission: 'expired' },
      { channel: 'whatsapp', value: '+5511999990011', permission: 'granted' },
    ];
    const destinations: {
      contactChannelId: string;
      contactId: string;
      channel: string;
      valueNormalized: string;
      isValid: boolean;
    }[] = [];
    for (const [i, c] of cases.entries()) {
      const contactId = await seedContact(ctx.organizationId, {
        name: `Caso ${i}`,
        channels: [c],
      });
      const channelId = await withOrgSql(ctx.organizationId, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `select id from app.contact_channels where contact_id = $1`,
          [contactId],
        );
        return rows[0]!.id;
      });
      destinations.push({
        contactChannelId: channelId,
        contactId,
        channel: c.channel,
        valueNormalized: c.value,
        isValid: true,
      });
    }
    await createSuppressionBlockSystem(workerDb, ctx.organizationId, ring, {
      valueKind: 'phone',
      value: '+5511999990011',
      channel: 'whatsapp',
      purpose: P,
      reason: 'opt_out',
      source: 'manual',
    });
    const batch = await withMember(webDb, ctx, (tx) =>
      evaluateEligibilityBatchInTx(tx, ctx.organizationId, ring, {
        destinations,
        purpose: P,
        at: AS_OF,
      }),
    );
    for (const d of destinations) {
      const individual = await evaluateContactEligibility(webDb, ctx, ring, {
        contactChannelId: d.contactChannelId,
        purpose: P,
        at: AS_OF,
      });
      const fromBatch = batch.get(d.contactChannelId)!;
      expect([fromBatch.result, fromBatch.reason]).toEqual([individual.result, individual.reason]);
    }
  });
});
