import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import {
  createSuppressionBlock,
  createSuppressionBlockSystem,
  eligibilityFingerprintForOrg,
  evaluateContactEligibility,
  evaluateContactEligibilitySystem,
  readStableState,
  releaseSuppressionBlock,
} from '../src/policy';
import { urls } from './env';

/**
 * Etapa 2.7b: motor de elegibilidade ponta a ponta. Keyrings: v1+v2 (atual
 * v2), só v2, só v1 e nulo — rotação, chave aposentada ativa/liberada e
 * sonda de integridade na forma corrigida da especificação.
 */

const webDb = createDatabase(urls.app, 'test-core-eligibility-web');
const workerDb = createDatabase(
  process.env['DATABASE_URL_WORKER']!,
  'test-core-eligibility-worker',
);
const migrator = new pg.Pool({ connectionString: urls.migrator });

const K1 = Buffer.alloc(32, 31).toString('base64');
const K2 = Buffer.alloc(32, 32).toString('base64');
const ringBoth = parseSuppressionKeyring(`v1:${K1},v2:${K2}`, 'v2');
const ringV2Only = parseSuppressionKeyring(`v2:${K2}`, 'v2');
const ringV1Current = parseSuppressionKeyring(`v1:${K1},v2:${K2}`, 'v1');

let seq = 0;
async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = { id: randomUUID(), email: `elig-${seq}-${randomUUID()}@x.test` };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Eleg ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { user, ctx: { organizationId: org.organizationId, userId: user.id } };
}

async function seedChannel(
  orgId: string,
  channel: string,
  value: string,
  permission?: { purpose: string; status: string; expiresAt?: string },
): Promise<string> {
  const client = await migrator.connect();
  try {
    await client.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    const { rows: c } = await client.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, 'Pessoa', 'lead') returning id`,
      [orgId],
    );
    const { rows: ch } = await client.query<{ id: string }>(
      `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
       values ($1, $2, $3, $4) returning id`,
      [orgId, c[0]!.id, channel, value],
    );
    if (permission) {
      await client.query(
        `insert into app.communication_permissions
           (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
            source, evidence, captured_at, expires_at, revocation_source)
         values ($1, $2, $3, $4, 'consent', $5, 'csv_import', '{"kind":"csv_row"}'::jsonb,
                 '2026-01-10T10:00:00Z', $6, $7)`,
        [
          orgId,
          ch[0]!.id,
          channel,
          permission.purpose,
          permission.status,
          permission.expiresAt ?? null,
          permission.status === 'revoked' ? 'subscriber_request' : null,
        ],
      );
    }
    return ch[0]!.id;
  } finally {
    await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    client.release();
  }
}

const P = 'commercial_reactivation';
const granted = { purpose: P, status: 'granted' };

afterAll(async () => {
  await Promise.allSettled([webDb.$client.end(), workerDb.$client.end(), migrator.end()]);
});

describe('evaluateContactEligibility (PR 2.7b)', () => {
  it('matriz básica: eligible, no_evidence, no_channel, outra finalidade, expirada, revogada', async () => {
    const { ctx } = await makeOrg();
    const withPerm = await seedChannel(ctx.organizationId, 'email', 'ok@x.com', granted);
    const noPerm = await seedChannel(ctx.organizationId, 'email', 'sem@x.com');
    const expired = await seedChannel(ctx.organizationId, 'email', 'exp@x.com', {
      purpose: P,
      status: 'granted',
      expiresAt: '2026-02-01T00:00:00Z',
    });
    const revoked = await seedChannel(ctx.organizationId, 'email', 'rev@x.com', {
      purpose: P,
      status: 'revoked',
    });
    const at = new Date('2026-06-01T00:00:00Z');
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: withPerm,
          purpose: P,
          at,
        })
      ).result,
    ).toBe('eligible');
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: noPerm,
          purpose: P,
          at,
        })
      ).reason,
    ).toBe('no_evidence');
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: randomUUID(),
          purpose: P,
          at,
        })
      ).reason,
    ).toBe('no_channel');
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: withPerm,
          purpose: 'service_followup',
          at,
        })
      ).reason,
    ).toBe('no_evidence');
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: expired,
          purpose: P,
          at,
        })
      ).reason,
    ).toBe('permission_expired');
    const rev = await evaluateContactEligibility(webDb, ctx, ringBoth, {
      contactChannelId: revoked,
      purpose: P,
      at,
    });
    expect([rev.result, rev.reason]).toEqual(['blocked', 'permission_revoked']);
    // Fronteira: antes de expirar, a mesma permissão é elegível.
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: expired,
          purpose: P,
          at: new Date('2026-01-15T00:00:00Z'),
        })
      ).result,
    ).toBe('eligible');
  });

  it('supressão prevalece; release restaura; escopo all; outro escopo não bloqueia', async () => {
    const { ctx } = await makeOrg();
    const chId = await seedChannel(ctx.organizationId, 'whatsapp', '+5511987651001', granted);
    const block = await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringBoth, {
      valueKind: 'phone',
      value: '+5511987651001',
      channel: 'whatsapp',
      purpose: P,
      reason: 'opt_out',
      source: 'whatsapp_inbound',
    });
    const blocked = await evaluateContactEligibility(webDb, ctx, ringBoth, {
      contactChannelId: chId,
      purpose: P,
    });
    expect([blocked.result, blocked.reason, blocked.suppressionRef]).toEqual([
      'blocked',
      'suppressed',
      block.entryId,
    ]);
    // Outra finalidade não é bloqueada por este block.
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: chId,
          purpose: 'service_followup',
        })
      ).reason,
    ).toBe('no_evidence');
    await releaseSuppressionBlock(webDb, ctx, block.entryId, 'revisão humana', {
      reauthenticatedAt: new Date(),
    });
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: chId,
          purpose: P,
        })
      ).result,
    ).toBe('eligible');
  });

  it('telefone e WhatsApp compartilham a identidade; e-mail é isolado', async () => {
    const { ctx } = await makeOrg();
    const phone = await seedChannel(ctx.organizationId, 'phone', '+5511987651002', granted);
    const whats = await seedChannel(ctx.organizationId, 'whatsapp', '+5511987651002', granted);
    const email = await seedChannel(ctx.organizationId, 'email', 'iso@x.com', granted);
    await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringBoth, {
      valueKind: 'phone',
      value: '+5511987651002',
      channel: 'all',
      purpose: 'all',
      reason: 'legal',
      source: 'manual',
      scopeJustification: 'determinação legal',
    });
    for (const id of [phone, whats]) {
      expect(
        (
          await evaluateContactEligibility(webDb, ctx, ringBoth, {
            contactChannelId: id,
            purpose: P,
          })
        ).reason,
      ).toBe('suppressed');
    }
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: email,
          purpose: P,
        })
      ).result,
    ).toBe('eligible');
  });

  it('keyring ausente → unknown; chave aposentada com block ativo cobrindo → unknown', async () => {
    const { ctx } = await makeOrg();
    const chId = await seedChannel(ctx.organizationId, 'email', 'aposentada@x.com', granted);
    expect(
      (await evaluateContactEligibility(webDb, ctx, null, { contactChannelId: chId, purpose: P }))
        .reason,
    ).toBe('keyring_unavailable');
    await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV1Current, {
      valueKind: 'email',
      value: 'aposentada@x.com',
      channel: 'email',
      purpose: P,
      reason: 'opt_out',
      source: 'manual',
    });
    // Com as duas versões, o block é localizado: blocked.
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringBoth, {
          contactChannelId: chId,
          purpose: P,
        })
      ).reason,
    ).toBe('suppressed');
    // Sem a v1 no keyring, não dá para provar que o block não é deste destino: unknown.
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringV2Only, {
          contactChannelId: chId,
          purpose: P,
        })
      ).reason,
    ).toBe('key_version_unavailable');
  });

  it('chave aposentada em cadeia já LIBERADA não gera unknown; block antigo de outro escopo também não', async () => {
    const { ctx } = await makeOrg();
    const chId = await seedChannel(ctx.organizationId, 'email', 'liberada@x.com', granted);
    const otherId = await seedChannel(ctx.organizationId, 'email', 'outra@x.com', granted);
    const block = await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV1Current, {
      valueKind: 'email',
      value: 'liberada@x.com',
      channel: 'email',
      purpose: P,
      reason: 'opt_out',
      source: 'manual',
    });
    await releaseSuppressionBlock(webDb, ctx, block.entryId, 'liberação revisada', {
      reauthenticatedAt: new Date(),
    });
    // Block antigo ATIVO, mas de outra finalidade: a sonda não dispara para P.
    await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringV1Current, {
      valueKind: 'email',
      value: 'outra@x.com',
      channel: 'email',
      purpose: 'service_followup',
      reason: 'opt_out',
      source: 'manual',
    });
    const d = await evaluateContactEligibility(webDb, ctx, ringV2Only, {
      contactChannelId: chId,
      purpose: P,
    });
    expect(d.result).toBe('eligible');
    const d2 = await evaluateContactEligibility(webDb, ctx, ringV2Only, {
      contactChannelId: otherId,
      purpose: P,
    });
    expect(d2.result).toBe('eligible');
    // Mas avaliar a finalidade do block antigo ativo dispara a sonda.
    expect(
      (
        await evaluateContactEligibility(webDb, ctx, ringV2Only, {
          contactChannelId: otherId,
          purpose: 'service_followup',
        })
      ).reason,
    ).toBe('key_version_unavailable');
  });

  it('isolamento entre organizações e ausência de PII na decisão', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const chId = await seedChannel(a.ctx.organizationId, 'email', 'segredo@x.com', granted);
    const cross = await evaluateContactEligibility(webDb, b.ctx, ringBoth, {
      contactChannelId: chId,
      purpose: P,
    });
    expect(cross.reason).toBe('no_channel');
    const own = await evaluateContactEligibility(webDb, a.ctx, ringBoth, {
      contactChannelId: chId,
      purpose: P,
    });
    expect(own.result).toBe('eligible');
    expect(JSON.stringify(own)).not.toContain('segredo@x.com');
    expect(own.rulesVersion).toBe('eligibility-v2');
  });

  it('falha de banco vira unknown/evaluation_failed (sistema)', async () => {
    const badDb = createDatabase(
      'postgres://retorna_worker:x@127.0.0.1:1/db',
      'test-core-eligibility-bad',
    );
    const d = await evaluateContactEligibilitySystem(badDb, randomUUID(), ringBoth, {
      contactChannelId: randomUUID(),
      purpose: P,
    });
    expect([d.result, d.reason]).toEqual(['unknown', 'evaluation_failed']);
    await badDb.$client.end().catch(() => null);
  });

  it('concorrência: decisões nunca misturam estados; após a revogação, tudo bloqueia', async () => {
    const { ctx } = await makeOrg();
    const chId = await seedChannel(ctx.organizationId, 'email', 'concorrencia@x.com', granted);
    const evals = Array.from({ length: 12 }, () =>
      evaluateContactEligibilitySystem(workerDb, ctx.organizationId, ringBoth, {
        contactChannelId: chId,
        purpose: P,
      }),
    );
    const revoke = (async () => {
      const client = await migrator.connect();
      try {
        await client.query(`select set_config('app.organization_id', $1, false)`, [
          ctx.organizationId,
        ]);
        await client.query(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, status, source,
              evidence, revocation_source, supersedes_id)
           select organization_id, contact_channel_id, channel, purpose, 'revoked', 'manual',
                  '{}'::jsonb, 'subscriber_request', id
             from app.communication_permissions
            where contact_channel_id = $1 and purpose = $2
              and not exists (select 1 from app.communication_permissions s
                               where s.supersedes_id = communication_permissions.id)`,
          [chId, P],
        );
      } finally {
        await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
        client.release();
      }
    })();
    const results = await Promise.all([...evals, revoke.then(() => null)]);
    for (const d of results.slice(0, 12)) {
      expect(['eligible', 'blocked']).toContain((d as { result: string }).result);
    }
    const after = await evaluateContactEligibilitySystem(workerDb, ctx.organizationId, ringBoth, {
      contactChannelId: chId,
      purpose: P,
    });
    expect(after.reason).toBe('permission_revoked');
  });
});

describe('evaluateContactEligibility — falha em contexto de membro', () => {
  it('banco inalcançável vira unknown/evaluation_failed também na variante de membro', async () => {
    const badDb = createDatabase('postgres://retorna_app:x@127.0.0.1:1/db', 'test-elig-bad-member');
    const d = await evaluateContactEligibility(
      badDb,
      { organizationId: randomUUID(), userId: randomUUID() },
      ringBoth,
      { contactChannelId: randomUUID(), purpose: P },
    );
    expect([d.result, d.reason]).toEqual(['unknown', 'evaluation_failed']);
    await badDb.$client.end().catch(() => null);
  });
});

describe('eligibilityFingerprint — assinatura das caudas (correção PR #21)', () => {
  it('substituição de cauda com a MESMA contagem altera o fingerprint; inclusão e remoção também', async () => {
    const { ctx } = await makeOrg();
    const chId = await seedChannel(ctx.organizationId, 'email', 'assinatura@x.com', granted);
    const fpOf = () =>
      eligibilityFingerprintForOrg(workerDb, ctx.organizationId, {
        contactChannelId: chId,
        purpose: P,
        valueKind: 'email',
        channel: 'email',
      });

    const fp0 = await fpOf();
    expect(await fpOf()).toBe(fp0); // sem alteração: estável

    const block = await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringBoth, {
      valueKind: 'email',
      value: 'assinatura@x.com',
      channel: 'email',
      purpose: P,
      reason: 'opt_out',
      source: 'manual',
    });
    const fp1 = await fpOf();
    expect(fp1).not.toBe(fp0); // inclusão de cauda

    // Substituição da cauda (revisão de escopo, caminho web de produção):
    // a contagem de caudas aplicáveis permanece 1, mas a assinatura
    // precisa mudar.
    await createSuppressionBlock(webDb, ctx, ringBoth, {
      valueKind: 'email',
      value: 'assinatura@x.com',
      channel: 'email',
      purpose: P,
      reason: 'complaint',
      source: 'manual',
      supersedesEntryId: block.entryId,
      reviewJustification: 'revisão de escopo',
    });
    const fp2 = await fpOf();
    expect(fp2).not.toBe(fp1);
    expect(fp2.split(':')[1]!.split(',')).toHaveLength(1); // mesma contagem, outra identidade
  });

  it('mudança roteirizada durante a leitura é detectada; instabilidade dupla não produz estado', async () => {
    const { ctx } = await makeOrg();
    const chId = await seedChannel(ctx.organizationId, 'email', 'roteiro@x.com', granted);
    const fp = () =>
      eligibilityFingerprintForOrg(workerDb, ctx.organizationId, {
        contactChannelId: chId,
        purpose: P,
        valueKind: 'email',
        channel: 'email',
      });
    let mutations = 0;
    const mutate = async () => {
      mutations++;
      await createSuppressionBlockSystem(workerDb, ctx.organizationId, ringBoth, {
        valueKind: 'email',
        value: `mutacao-${mutations}@x.com`,
        channel: 'email',
        purpose: P,
        reason: 'manual',
        source: 'manual',
      });
    };
    // Primeira leitura muda o estado (instável); a segunda, não (estável).
    let calls = 0;
    const stable = await readStableState(async () => {
      calls++;
      if (calls === 1) await mutate();
      return calls;
    }, fp);
    expect(stable).toEqual({ stable: true, state: 2 });
    // Toda leitura muda o estado: nenhuma é utilizável.
    const unstable = await readStableState(async () => {
      await mutate();
      return 0;
    }, fp);
    expect(unstable).toEqual({ stable: false });
  });
});
