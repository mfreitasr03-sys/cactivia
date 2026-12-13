import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  coveringBlock,
  createSuppressionBlock,
  createSuppressionBlockSystem,
  ensureErasureSuppressions,
  releaseSuppressionBlock,
  resolveActiveSuppressions,
  revokePermissionWithSuppression,
  SuppressionError,
} from '../src/policy';
import { urls } from './env';

/**
 * Etapa 2, PR 2.7a: serviço de supressão e HMAC. Keyring de teste com duas
 * versões; blocos pela web (papel app, migração 0013) e pelo sistema
 * (papel worker); revogação atômica com supressão.
 */

const webDb = createDatabase(urls.app, 'test-core-suppression-web');
const workerDb = createDatabase(
  process.env['DATABASE_URL_WORKER']!,
  'test-core-suppression-worker',
);
const migrator = new pg.Pool({ connectionString: urls.migrator });

const K1 = Buffer.alloc(32, 11).toString('base64');
const K2 = Buffer.alloc(32, 22).toString('base64');
const ringV1 = parseSuppressionKeyring(`v1:${K1},v2:${K2}`, 'v1');
const ringV2 = parseSuppressionKeyring(`v1:${K1},v2:${K2}`, 'v2');

let seq = 0;
async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `supp-${seq}-${randomUUID()}@example.com`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Supressão ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
}

async function activeFor(db: typeof webDb, orgId: string, kind: 'email' | 'phone', value: string) {
  return resolveActiveSuppressions(db, orgId, ringV2, kind, value);
}

/** Consulta de verificação com o contexto da organização (RLS forçada). */
async function queryAs<T extends Record<string, unknown>>(
  orgId: string,
  text: string,
  params: unknown[],
): Promise<T[]> {
  const client = await migrator.connect();
  try {
    await client.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    const { rows } = await client.query<T>(text, params);
    return rows;
  } finally {
    await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    client.release();
  }
}

afterAll(async () => {
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

describe('serviço de supressão (PR 2.7a)', () => {
  it('block pela web + resolução por canal/finalidade e alcance all', async () => {
    const { ctx } = await makeOrg();
    const { entryId } = await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'phone',
      value: '+55 11 98765-0001',
      channel: 'whatsapp',
      purpose: 'commercial_reactivation',
      reason: 'opt_out',
      source: 'manual',
    });
    expect(entryId).toBeTruthy();
    const active = await activeFor(webDb, ctx.organizationId, 'phone', '+5511987650001');
    expect(active).toHaveLength(1);
    expect(coveringBlock(active, 'whatsapp', 'commercial_reactivation')?.id).toBe(entryId);
    expect(coveringBlock(active, 'phone', 'commercial_reactivation')).toBeNull();
    expect(coveringBlock(active, 'whatsapp', 'service_followup')).toBeNull();

    await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'phone',
      value: '+5511987650001',
      channel: 'all',
      purpose: 'all',
      reason: 'legal',
      source: 'manual',
      scopeJustification: 'determinação legal registrada',
    });
    const after = await activeFor(webDb, ctx.organizationId, 'phone', '+5511987650001');
    expect(after).toHaveLength(2);
    expect(coveringBlock(after, 'phone', 'service_followup')).not.toBeNull();
  });

  it('release encerra só o block referenciado; segundo release é recusado', async () => {
    const { ctx } = await makeOrg();
    const a = await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'email',
      value: 'um@x.com',
      channel: 'email',
      purpose: 'commercial_reactivation',
      reason: 'opt_out',
      source: 'manual',
    });
    const b = await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'email',
      value: 'um@x.com',
      channel: 'email',
      purpose: 'service_followup',
      reason: 'complaint',
      source: 'manual',
    });
    await releaseSuppressionBlock(webDb, ctx, a.entryId, 'titular pediu reconsideração', {
      reauthenticatedAt: new Date(),
    });
    const active = await activeFor(webDb, ctx.organizationId, 'email', 'um@x.com');
    // O release vira a cauda da cadeia de A; B continua vigente sozinho.
    expect(active).toHaveLength(2);
    expect(active.find((e) => e.effect === 'release')).toBeTruthy();
    expect(coveringBlock(active, 'email', 'commercial_reactivation')).toBeNull();
    expect(coveringBlock(active, 'email', 'service_followup')?.id).toBe(b.entryId);
    await expect(
      releaseSuppressionBlock(webDb, ctx, a.entryId, 'de novo', { reauthenticatedAt: new Date() }),
    ).rejects.toBeInstanceOf(SuppressionError);
  });

  it('versão antiga continua reconhecida após rotação da atual; isolamento entre orgs', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const { entryId } = await createSuppressionBlock(webDb, a.ctx, ringV1, {
      valueKind: 'email',
      value: 'rotacao@x.com',
      channel: 'email',
      purpose: 'commercial_reactivation',
      reason: 'opt_out',
      source: 'manual',
    });
    const active = await activeFor(webDb, a.ctx.organizationId, 'email', 'rotacao@x.com');
    expect(active.find((e) => e.id === entryId)?.keyVersion).toBe('v1');
    const other = await activeFor(webDb, b.ctx.organizationId, 'email', 'rotacao@x.com');
    expect(other).toEqual([]);
    await expect(
      releaseSuppressionBlock(webDb, b.ctx, entryId, 'tentativa cruzada', {
        reauthenticatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 'entry_not_found' });
  });

  it('sem keyring, tudo falha fechado; payload não falsifica revisor', async () => {
    const { ctx } = await makeOrg();
    await expect(
      createSuppressionBlock(webDb, ctx, null, {
        valueKind: 'email',
        value: 'sem@x.com',
        channel: 'email',
        purpose: 'commercial_reactivation',
        reason: 'opt_out',
        source: 'manual',
      }),
    ).rejects.toMatchObject({ code: 'keys_unavailable' });
    const { entryId } = await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'email',
      value: 'revisor@x.com',
      channel: 'email',
      purpose: 'commercial_reactivation',
      reason: 'opt_out',
      source: 'manual',
    });
    const { entryId: releaseId } = await releaseSuppressionBlock(
      webDb,
      ctx,
      entryId,
      'revisão humana registrada',
      { reauthenticatedAt: new Date() },
    );
    const rows = await queryAs<{ reviewed_by: string; created_by: string }>(
      ctx.organizationId,
      `select reviewed_by, created_by from app.suppression_entries where id = $1`,
      [releaseId],
    );
    expect(rows[0]!.reviewed_by).toBe(ctx.userId);
    expect(rows[0]!.created_by).toBe(ctx.userId);
    // Auditoria sem destino, sem HMAC e sem chave.
    const audits = await queryAs<{ metadata: Record<string, unknown> }>(
      ctx.organizationId,
      `select metadata from app.audit_log where entity_id = $1`,
      [releaseId],
    );
    expect(JSON.stringify(audits)).not.toContain('revisor@x.com');
  });

  it('concorrência: dois releases simultâneos do mesmo block — só um vence', async () => {
    const { ctx } = await makeOrg();
    const { entryId } = await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'phone',
      value: '+5511987650002',
      channel: 'phone',
      purpose: 'commercial_reactivation',
      reason: 'opt_out',
      source: 'manual',
    });
    const results = await Promise.allSettled([
      releaseSuppressionBlock(webDb, ctx, entryId, 'release A', { reauthenticatedAt: new Date() }),
      releaseSuppressionBlock(webDb, ctx, entryId, 'release B', { reauthenticatedAt: new Date() }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('revogação + supressão atômicas; falha na supressão desfaz a revogação', async () => {
    const { ctx } = await makeOrg();
    const orgId = ctx.organizationId;
    const channelId = await (async () => {
      const client = await migrator.connect();
      try {
        await client.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
        const { rows: c } = await client.query<{ id: string }>(
          `insert into app.contacts (organization_id, full_name, universe)
           values ($1, 'Revoga', 'lead') returning id`,
          [orgId],
        );
        const { rows: ch } = await client.query<{ id: string }>(
          `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
           values ($1, $2, 'email', 'revoga@x.com') returning id`,
          [orgId, c[0]!.id],
        );
        await client.query(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
              source, evidence, captured_at)
           values ($1, $2, 'email', 'commercial_reactivation', 'consent', 'granted',
                   'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
          [orgId, ch[0]!.id],
        );
        return ch[0]!.id;
      } finally {
        await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
        client.release();
      }
    })();

    // Falha deliberada: canal 'all' sem justificativa → nada é gravado.
    await expect(
      revokePermissionWithSuppression(workerDb, ringV2, {
        organizationId: orgId,
        contactChannelId: channelId,
        purpose: 'commercial_reactivation',
        revocationSource: 'subscriber_request',
        suppressionChannel: 'all',
        suppressionReason: 'opt_out',
      }),
    ).rejects.toBeInstanceOf(SuppressionError);
    const afterFail = await queryAs<{ status: string }>(
      orgId,
      `select status from app.communication_permissions where contact_channel_id = $1
        order by seq desc limit 1`,
      [channelId],
    );
    expect(afterFail[0]!.status).toBe('granted');

    const ok = await revokePermissionWithSuppression(workerDb, ringV2, {
      organizationId: orgId,
      contactChannelId: channelId,
      purpose: 'commercial_reactivation',
      revocationSource: 'subscriber_request',
      suppressionChannel: 'email',
      suppressionReason: 'opt_out',
    });
    expect(ok.revoked).toBe(true);
    expect(ok.suppressionEntryId).toBeTruthy();
    const tail = await queryAs<{ status: string }>(
      orgId,
      `select status from app.communication_permissions where contact_channel_id = $1
        order by seq desc limit 1`,
      [channelId],
    );
    expect(tail[0]!.status).toBe('revoked');
    const active = await activeFor(workerDb, orgId, 'email', 'revoga@x.com');
    expect(coveringBlock(active, 'email', 'commercial_reactivation')?.id).toBe(
      ok.suppressionEntryId,
    );
    const audits = await queryAs<{ action: string }>(
      orgId,
      `select action from app.audit_log where organization_id = $1 order by created_at`,
      [orgId],
    );
    expect(audits.map((a) => a.action)).toContain('permission.revoked');
    expect(audits.map((a) => a.action)).toContain('suppression.block_created');
  });

  it('block de sistema (worker) é reconhecido na resolução web', async () => {
    const { ctx } = await makeOrg();
    await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
      valueKind: 'phone',
      value: '+5511987650003',
      channel: 'whatsapp',
      purpose: 'commercial_reactivation',
      reason: 'opt_out',
      source: 'whatsapp_inbound',
    });
    const active = await activeFor(webDb, ctx.organizationId, 'phone', '+5511987650003');
    expect(active).toHaveLength(1);
  });
});

describe('validações e caminhos de erro (cobertura PR 2.7b)', () => {
  it('assertBlockInput rejeita combinações inválidas', async () => {
    const { ctx } = await makeOrg();
    const base = {
      valueKind: 'email' as const,
      value: 'v@x.com',
      channel: 'email',
      purpose: 'commercial_reactivation',
      reason: 'manual',
      source: 'manual',
    };
    await expect(
      createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
        ...base,
        channel: 'sms',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
        ...base,
        purpose: 'marketing',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
        ...base,
        reason: 'desconhecido',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
        ...base,
        valueKind: 'phone',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
        ...base,
        channel: 'all',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, { ...base, source: ' ' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('papel viewer não cria supressão (forbidden); substituição exige justificativa e alvo real', async () => {
    const { ctx } = await makeOrg();
    const viewerId = randomUUID();
    const client = await migrator.connect();
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      await client.query(
        `insert into app.memberships (organization_id, user_id, email, role, status)
         values ($1, $2, 'viewer@x.test', 'viewer', 'active')`,
        [ctx.organizationId, viewerId],
      );
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
    await expect(
      createSuppressionBlock(
        webDb,
        { organizationId: ctx.organizationId, userId: viewerId },
        ringV2,
        {
          valueKind: 'email',
          value: 'papel@x.com',
          channel: 'email',
          purpose: 'commercial_reactivation',
          reason: 'manual',
          source: 'manual',
        },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });

    const block = await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'email',
      value: 'subst@x.com',
      channel: 'email',
      purpose: 'commercial_reactivation',
      reason: 'manual',
      source: 'manual',
    });
    await expect(
      createSuppressionBlock(webDb, ctx, ringV2, {
        valueKind: 'email',
        value: 'subst@x.com',
        channel: 'email',
        purpose: 'service_followup',
        reason: 'manual',
        source: 'manual',
        supersedesEntryId: block.entryId,
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      createSuppressionBlock(webDb, ctx, ringV2, {
        valueKind: 'email',
        value: 'subst@x.com',
        channel: 'email',
        purpose: 'service_followup',
        reason: 'manual',
        source: 'manual',
        supersedesEntryId: randomUUID(),
        reviewJustification: 'revisão de escopo',
      }),
    ).rejects.toMatchObject({ code: 'entry_not_found' });
    const successor = await createSuppressionBlock(webDb, ctx, ringV2, {
      valueKind: 'email',
      value: 'subst@x.com',
      channel: 'email',
      purpose: 'service_followup',
      reason: 'manual',
      source: 'manual',
      supersedesEntryId: block.entryId,
      reviewJustification: 'revisão de escopo',
    });
    expect(successor.entryId).not.toBe(block.entryId);
    // Liberar uma entrada que não é block é estado inválido.
    await expect(
      releaseSuppressionBlock(webDb, ctx, successor.entryId, '  ', {
        reauthenticatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    const rel = await releaseSuppressionBlock(webDb, ctx, successor.entryId, 'encerrar', {
      reauthenticatedAt: new Date(),
    });
    await expect(
      releaseSuppressionBlock(webDb, ctx, rel.entryId, 'de novo', {
        reauthenticatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  });

  it('revogação: validações e alreadySuppressed', async () => {
    const { ctx } = await makeOrg();
    const { rows: chRows } = await (async () => {
      const client = await migrator.connect();
      try {
        await client.query(`select set_config('app.organization_id', $1, false)`, [
          ctx.organizationId,
        ]);
        const { rows: c } = await client.query<{ id: string }>(
          `insert into app.contacts (organization_id, full_name, universe)
           values ($1, 'Pessoa', 'lead') returning id`,
          [ctx.organizationId],
        );
        const { rows: ch } = await client.query<{ id: string }>(
          `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
           values ($1, $2, 'email', 'rev-cobertura@x.com') returning id`,
          [ctx.organizationId, c[0]!.id],
        );
        await client.query(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
              source, evidence, captured_at)
           values ($1, $2, 'email', 'commercial_reactivation', 'consent', 'granted',
                   'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
          [ctx.organizationId, ch[0]!.id],
        );
        return { rows: ch };
      } finally {
        await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
        client.release();
      }
    })();
    const channelId = chRows[0]!.id;
    const base = {
      organizationId: ctx.organizationId,
      contactChannelId: channelId,
      purpose: 'commercial_reactivation',
      revocationSource: 'subscriber_request',
      suppressionChannel: 'email',
      suppressionReason: 'opt_out',
    };
    await expect(
      revokePermissionWithSuppression(workerDb, ringV2, { ...base, purpose: 'marketing' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      revokePermissionWithSuppression(workerDb, ringV2, { ...base, revocationSource: ' ' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      revokePermissionWithSuppression(workerDb, ringV2, { ...base, suppressionChannel: 'sms' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      revokePermissionWithSuppression(workerDb, ringV2, {
        ...base,
        contactChannelId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'entry_not_found' });
    const first = await revokePermissionWithSuppression(workerDb, ringV2, base);
    expect(first.alreadySuppressed).toBe(false);
    const second = await revokePermissionWithSuppression(workerDb, ringV2, base);
    expect(second.alreadySuppressed).toBe(true);
    expect(second.suppressionEntryId).toBe(first.suppressionEntryId);
  });
});

describe('ensureErasureSuppressions — garantia D12 (correção PR #22)', () => {
  const email = () => `d12-${randomUUID()}@x.test`;

  /** Semeia um block all/all de outro motivo para a identidade. */
  async function seedForeignBlock(orgId: string, value: string, reason: 'opt_out' | 'legal') {
    return createSuppressionBlockSystem(workerDb, orgId, ringV2, {
      valueKind: 'email',
      value,
      channel: 'all',
      purpose: 'all',
      reason,
      source: 'manual',
      scopeJustification: `Block ${reason} de teste (alcance total).`,
    });
  }

  /** Blocks VIGENTES da identidade, por motivo. */
  async function vigenteByReason(orgId: string, value: string) {
    const actives = await activeFor(webDb, orgId, 'email', value);
    const byReason = (reason: string) =>
      actives.filter((e) => e.effect === 'block' && e.reason === reason);
    return {
      all: actives,
      erasure: byReason('erasure'),
      foreign: actives.filter((e) => e.effect === 'block' && e.reason !== 'erasure'),
    };
  }

  async function ensure(orgId: string, userId: string, value: string) {
    return withMember(webDb, { organizationId: orgId, userId }, async (tx) =>
      ensureErasureSuppressions(tx, orgId, ringV2, userId, {
        emails: [value],
        phones: [],
        externalRefs: [],
      }),
    );
  }

  it('somente opt_out vigente: ensure cria block erasure sem tocar no opt_out', async () => {
    const { ctx } = await makeOrg();
    const value = email();
    const foreign = await seedForeignBlock(ctx.organizationId, value, 'opt_out');
    const ensured = await ensure(ctx.organizationId, ctx.userId, value);
    expect(ensured).toBe(1);
    const { erasure, foreign: after } = await vigenteByReason(ctx.organizationId, value);
    expect(erasure).toHaveLength(1);
    expect(erasure[0]!.channel).toBe('all');
    expect(erasure[0]!.purpose).toBe('all');
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(foreign.entryId);
  });

  it('somente legal vigente: ensure cria block erasure sem tocar no legal', async () => {
    const { ctx } = await makeOrg();
    const value = email();
    const foreign = await seedForeignBlock(ctx.organizationId, value, 'legal');
    const ensured = await ensure(ctx.organizationId, ctx.userId, value);
    expect(ensured).toBe(1);
    const { erasure, foreign: after } = await vigenteByReason(ctx.organizationId, value);
    expect(erasure).toHaveLength(1);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(foreign.entryId);
  });

  it('erasure vigente: ensure reutiliza sem duplicar', async () => {
    const { ctx } = await makeOrg();
    const value = email();
    const first = await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
      valueKind: 'email',
      value,
      channel: 'all',
      purpose: 'all',
      reason: 'erasure',
      source: 'contact_erasure',
      scopeJustification: 'Exclusão de contato (D12): alcance total do identificador.',
    });
    const ensured = await ensure(ctx.organizationId, ctx.userId, value);
    expect(ensured).toBe(1);
    const { erasure } = await vigenteByReason(ctx.organizationId, value);
    expect(erasure).toHaveLength(1);
    expect(erasure[0]!.id).toBe(first.entryId);
  });

  it('erasure e opt_out vigentes: ambos permanecem intactos', async () => {
    const { ctx } = await makeOrg();
    const value = email();
    const foreign = await seedForeignBlock(ctx.organizationId, value, 'opt_out');
    const own = await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
      valueKind: 'email',
      value,
      channel: 'all',
      purpose: 'all',
      reason: 'erasure',
      source: 'contact_erasure',
      scopeJustification: 'Exclusão de contato (D12): alcance total do identificador.',
    });
    const ensured = await ensure(ctx.organizationId, ctx.userId, value);
    expect(ensured).toBe(1);
    const { erasure, foreign: after } = await vigenteByReason(ctx.organizationId, value);
    expect(erasure).toHaveLength(1);
    expect(erasure[0]!.id).toBe(own.entryId);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(foreign.entryId);
  });

  it('release de block all/all funciona (herda justificativa de alcance)', async () => {
    const { ctx } = await makeOrg();
    const value = email();
    const block = await seedForeignBlock(ctx.organizationId, value, 'opt_out');
    const released = await releaseSuppressionBlock(
      webDb,
      ctx,
      block.entryId,
      'liberação de teste',
      { reauthenticatedAt: new Date() },
    );
    expect(released.entryId).toBeTruthy();
    const { foreign } = await vigenteByReason(ctx.organizationId, value);
    expect(foreign).toHaveLength(0);
  });

  it('release de erasure é proibido — ensure reutiliza o block vigente', async () => {
    const { ctx } = await makeOrg();
    const value = email();
    const old = await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV2, {
      valueKind: 'email',
      value,
      channel: 'all',
      purpose: 'all',
      reason: 'erasure',
      source: 'contact_erasure',
      scopeJustification: 'Exclusão de contato (D12): alcance total do identificador.',
    });
    // Auditoria minuciosa 3.1: release genérico de erasure ressuscitaria o
    // excluído na reimportação — proibido para qualquer papel.
    await expect(
      releaseSuppressionBlock(webDb, ctx, old.entryId, 'liberação de teste', {
        reauthenticatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // Criação manual com reason erasure também é proibida (motivo D12).
    await expect(
      createSuppressionBlock(webDb, ctx, ringV2, {
        valueKind: 'email',
        value,
        channel: 'all',
        purpose: 'all',
        reason: 'erasure',
        source: 'manual',
        scopeJustification: 'tentativa manual',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const ensured = await ensure(ctx.organizationId, ctx.userId, value);
    expect(ensured).toBe(1);
    const { erasure } = await vigenteByReason(ctx.organizationId, value);
    expect(erasure).toHaveLength(1);
    expect(erasure[0]!.id).toBe(old.entryId);
    // Sem sucessor: o block antigo nunca foi liberado.
    const rows = await queryAs<{ id: string; hasSuccessor: boolean }>(
      ctx.organizationId,
      `select e.id, exists (select 1 from app.suppression_entries s where s.supersedes_id = e.id) as "hasSuccessor"
         from app.suppression_entries e where e.id = $1`,
      [old.entryId],
    );
    expect(rows[0]!.hasSuccessor).toBe(false);
  });
});
