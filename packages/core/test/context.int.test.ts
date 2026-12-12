import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@retorna/db';
import { FakeLlm } from '../src/ai';
import {
  ContextError,
  buildContextSnapshotForMember,
  buildContextSnapshotSystem,
  buildContextSnapshotsForOrg,
  getLatestContextSnapshotForMember,
} from '../src/context';
import { validateEvidenceInDb } from '../src/context/service';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { urls } from './env';

/**
 * Etapa 2.8: Context Engine v1 ponta a ponta — persistência imutável,
 * dedupe por fingerprint, cadeia supersedes, isolamento entre organizações,
 * sensível/raw fora do snapshot, sem histórico → neutral, cascata na
 * exclusão do contato e porta LLM sem vazar fato.
 */

const webDb = createDatabase(urls.app, 'test-core-context-web');
const workerDb = createDatabase(process.env['DATABASE_URL_WORKER']!, 'test-core-context-worker');
const migrator = new pg.Pool({ connectionString: urls.migrator });
const appPool = new pg.Pool({ connectionString: urls.app });
const AS_OF = new Date('2026-12-12T12:00:00.000Z');

let seq = 0;
async function makeOrg() {
  seq++;
  const user: AuthenticatedUser = {
    id: randomUUID(),
    email: `context-${seq}-${randomUUID()}@x.test`,
  };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Org Contexto ${seq}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  return { ctx: { organizationId: org.organizationId, userId: user.id } };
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

/** Contato completo com segredos plantados em raw, nota livre e evento sensível. */
async function seedComplete(orgId: string): Promise<string> {
  return withOrgSql(orgId, async (c) => {
    const { rows: co } = await c.query<{ id: string }>(
      `insert into app.companies (organization_id, name, name_normalized, segment, raw)
       values ($1, 'Empresa Exemplo', 'empresa exemplo', 'varejo', '{"segredo":"RAW-EMPRESA"}'::jsonb)
       returning id`,
      [orgId],
    );
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts
         (organization_id, full_name, universe, owner_name, company_id, raw)
       values ($1, 'Pessoa', 'lead', 'Ana', $2, '{"segredo":"RAW-CONTATO"}'::jsonb)
       returning id`,
      [orgId, co[0]!.id],
    );
    const contactId = ct[0]!.id;
    await c.query(
      `insert into app.deals
         (organization_id, contact_id, stage, status, product_names, loss_reason_raw, opened_at, raw)
       values ($1, $2, 'proposal', 'open', array['Plano Pro'], 'TEXTO-LIVRE-PERDA',
               '2026-11-01T00:00:00Z', '{"segredo":"RAW-DEAL"}'::jsonb)`,
      [orgId, contactId],
    );
    await c.query(
      `insert into app.timeline_events
         (organization_id, contact_id, type, direction, occurred_at, summary, body, sensitivity, source, dedup_key)
       values
         ($1, $2, 'message', 'inbound', '2026-11-20T00:00:00Z', 'RESUMO-SECRETO', 'CORPO-SECRETO', 'normal', 'csv_import', $3),
         ($1, $2, 'proposal', 'outbound', '2026-11-22T00:00:00Z', null, null, 'normal', 'csv_import', $4),
         ($1, $2, 'note', null, '2026-11-25T00:00:00Z', 'EVENTO-SENSIVEL', null, 'sensitive', 'csv_import', $5)`,
      [orgId, contactId, randomUUID(), randomUUID(), randomUUID()],
    );
    return contactId;
  });
}

async function seedEmpty(orgId: string): Promise<string> {
  return withOrgSql(orgId, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe)
       values ($1, 'Sem Histórico', 'lead') returning id`,
      [orgId],
    );
    return rows[0]!.id;
  });
}

afterAll(async () => {
  await Promise.allSettled([
    webDb.$client.end(),
    workerDb.$client.end(),
    migrator.end(),
    appPool.end(),
  ]);
});

describe('Context Engine v1 (2.8)', () => {
  it('constrói, persiste e deduplica por fingerprint; sensível/raw/texto livre fora', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedComplete(ctx.organizationId);

    const first = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });
    expect(first.reused).toBe(false);
    expect(first.package.sufficiency.level).toBe('sufficient');
    expect(first.package.strategy).toBe('contextual');
    expect(first.package.inferences).toEqual([]);
    expect(first.package.facts.every((f) => f.evidence.length >= 1)).toBe(true);
    const serialized = JSON.stringify(first.package);
    for (const secret of [
      'RAW-EMPRESA',
      'RAW-CONTATO',
      'RAW-DEAL',
      'TEXTO-LIVRE-PERDA',
      'RESUMO-SECRETO',
      'CORPO-SECRETO',
      'EVENTO-SENSIVEL',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    // Evento sensível nem entra na timeline resumida.
    expect(first.package.timelineTotal).toBe(2);

    const again = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });
    expect(again.reused).toBe(true);
    expect(again.snapshotId).toBe(first.snapshotId);

    const latest = await getLatestContextSnapshotForMember(webDb, ctx, { contactId });
    expect(latest?.snapshotId).toBe(first.snapshotId);
  });

  it('mudança de entrada gera snapshot novo com supersedes; anterior preservado', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedComplete(ctx.organizationId);
    const first = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });

    await withOrgSql(ctx.organizationId, (c) =>
      c.query(
        `update app.deals set product_names = array['Plano Enterprise']
                where contact_id = $1`,
        [contactId],
      ),
    );
    const second = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });
    expect(second.reused).toBe(false);
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect(second.package.inputFingerprint).not.toBe(first.package.inputFingerprint);

    const rows = await withOrgSql(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ id: string; supersedes_id: string | null }>(
        `select id, supersedes_id from app.context_snapshots
          where contact_id = $1 order by created_at, id`,
        [contactId],
      );
      return rows;
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === second.snapshotId)?.supersedes_id).toBe(first.snapshotId);
  });

  it('sem histórico → insufficient + neutral sem erro; cascata apaga snapshots', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedEmpty(ctx.organizationId);
    const built = await buildContextSnapshotSystem(workerDb, ctx.organizationId, {
      contactId,
      asOf: AS_OF,
    });
    expect(built.package.sufficiency.level).toBe('insufficient');
    expect(built.package.strategy).toBe('neutral');
    expect(built.package.strategyReason).toBe('no_history');

    await withOrgSql(ctx.organizationId, (c) =>
      c.query(`delete from app.contacts where id = $1`, [contactId]),
    );
    const remaining = await withOrgSql(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ n: number }>(
        `select count(*)::int as n from app.context_snapshots where contact_id = $1`,
        [contactId],
      );
      return rows[0]!.n;
    });
    expect(remaining).toBe(0);
  });

  it('isolamento: contato de outra organização é erro, sem snapshot', async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const contactId = await seedComplete(a.ctx.organizationId);
    await expect(
      buildContextSnapshotForMember(webDb, b.ctx, { contactId, asOf: AS_OF }),
    ).rejects.toMatchObject({ name: 'ContextError', code: 'contact_not_found' });
    await expect(
      getLatestContextSnapshotForMember(webDb, b.ctx, { contactId }),
    ).resolves.toBeNull();
    const count = await withOrgSql(b.ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ n: number }>(
        `select count(*)::int as n from app.context_snapshots`,
      );
      return rows[0]!.n;
    });
    expect(count).toBe(0);
  });

  it('imutabilidade: UPDATE e DELETE recusados para o papel da web', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedComplete(ctx.organizationId);
    const built = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });

    const client = await appPool.connect();
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      await expect(
        client.query(`update app.context_snapshots set strategy = 'neutral' where id = $1`, [
          built.snapshotId,
        ]),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        client.query(`delete from app.context_snapshots where id = $1`, [built.snapshotId]),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
  });

  it('extrator malicioso não produz fato (porta D9 não vaza)', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedComplete(ctx.organizationId);
    const malicious = new FakeLlm([
      { kind: 'objection', statement: 'Sem evidência', evidenceEventIds: [], confidence: 0.99 },
      {
        kind: 'objection',
        statement: 'Evidência inventada',
        evidenceEventIds: [randomUUID()],
        confidence: 0.99,
      },
    ]);
    const withExtractor = await buildContextSnapshotForMember(webDb, ctx, {
      contactId,
      asOf: AS_OF,
      extractor: malicious,
    });
    expect(withExtractor.package.inferences).toEqual([]);
    expect(withExtractor.package.facts.every((f) => f.origin === 'structured')).toBe(true);
    expect(JSON.stringify(withExtractor.package)).not.toContain('objection');
  });

  it('lote sob demanda: constrói, reutiliza e isola falha por contato', async () => {
    const { ctx } = await makeOrg();
    const complete = await seedComplete(ctx.organizationId);
    const empty = await seedEmpty(ctx.organizationId);
    const { withTenant } = await import('@retorna/db');
    const summary = await withTenant(workerDb, ctx.organizationId, (tx) =>
      buildContextSnapshotsForOrg(tx, ctx.organizationId, {
        asOf: AS_OF,
        contactIds: [complete, empty, randomUUID()],
      }),
    );
    expect(summary).toMatchObject({ requested: 3, built: 2, reused: 0 });
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0]!.code).toBe('contact_not_found');
    const again = await withTenant(workerDb, ctx.organizationId, (tx) =>
      buildContextSnapshotsForOrg(tx, ctx.organizationId, {
        asOf: AS_OF,
        contactIds: [complete, empty],
      }),
    );
    expect(again).toMatchObject({ requested: 2, built: 0, reused: 2, failed: [] });
  });

  it('endurecimento 1: evidência contact/company de outro id é recusada no banco', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedComplete(ctx.organizationId);
    const built = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });
    const { withTenant } = await import('@retorna/db');
    for (const type of ['contact', 'company'] as const) {
      const forged = structuredClone(built.package);
      forged.facts = [
        {
          id: 'fact:forged',
          kind: 'owner',
          statement: 'Forjado',
          evidence: [{ type, id: randomUUID() }],
          origin: 'structured',
        },
      ];
      await expect(
        withTenant(workerDb, ctx.organizationId, (tx) =>
          validateEvidenceInDb(tx, contactId, null, forged),
        ),
      ).rejects.toMatchObject({ name: 'ContextError', code: 'evidence_invalid' });
    }
  });

  it('endurecimento 2: INSERT direto sem forma/evidência é recusado pelo banco (0027)', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedComplete(ctx.organizationId);
    const built = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });
    const client = await appPool.connect();
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      const insert = (pkg: unknown, fingerprint: string) =>
        client.query(
          `insert into app.context_snapshots
             (organization_id, contact_id, engine_version, as_of, input_fingerprint,
              universe, stage, interruption, sufficiency_level, sufficiency_score,
              strategy, requires_human_review, package)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
          [
            ctx.organizationId,
            contactId,
            built.package.engineVersion,
            AS_OF.toISOString(),
            fingerprint,
            built.package.universe,
            built.package.stage,
            built.package.interruption,
            built.package.sufficiency.level,
            built.package.sufficiency.score,
            built.package.strategy,
            built.package.requiresHumanReview,
            JSON.stringify(pkg),
          ],
        );
      await expect(insert({}, 'b'.repeat(64))).rejects.toThrow(/check constraint/i);
      const noEvidence = structuredClone(built.package);
      noEvidence.facts[0]!.evidence = [];
      noEvidence.inputFingerprint = 'c'.repeat(64);
      await expect(insert(noEvidence, 'c'.repeat(64))).rejects.toThrow(/check constraint/i);
      const incoherent = structuredClone(built.package);
      incoherent.stage = 'lost';
      incoherent.inputFingerprint = 'd'.repeat(64);
      await expect(insert(incoherent, 'd'.repeat(64))).rejects.toThrow(/check constraint/i);
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }
  });

  it('endurecimento 3+4: asOf recorta futuro no serviço; lote explícito tem teto e dedupe', async () => {
    const { ctx } = await makeOrg();
    const contactId = await seedComplete(ctx.organizationId);
    await withOrgSql(ctx.organizationId, (c) =>
      c.query(
        `insert into app.timeline_events
           (organization_id, contact_id, type, direction, occurred_at, sensitivity, source, dedup_key)
         values ($1, $2, 'purchase', 'inbound', '2027-01-01T00:00:00Z', 'normal', 'csv_import', $3)`,
        [ctx.organizationId, contactId, randomUUID()],
      ),
    );
    const built = await buildContextSnapshotForMember(webDb, ctx, { contactId, asOf: AS_OF });
    expect(built.package.timelineTotal).toBe(2);
    expect(built.package.facts.map((f) => f.kind)).not.toContain('purchase');

    const { withTenant } = await import('@retorna/db');
    await expect(
      withTenant(workerDb, ctx.organizationId, (tx) =>
        buildContextSnapshotsForOrg(tx, ctx.organizationId, {
          asOf: AS_OF,
          contactIds: Array.from({ length: 5001 }, () => randomUUID()),
        }),
      ),
    ).rejects.toMatchObject({ name: 'ContextError', code: 'batch_too_large' });
    const deduped = await withTenant(workerDb, ctx.organizationId, (tx) =>
      buildContextSnapshotsForOrg(tx, ctx.organizationId, {
        asOf: AS_OF,
        contactIds: [contactId, contactId],
      }),
    );
    expect(deduped).toMatchObject({ requested: 1, reused: 1, failed: [] });
  });

  it('snapshot de versão antiga como último: getLatest não lança; build substitui', async () => {
    const { ctx } = await makeOrg();
    const sourceId = await seedComplete(ctx.organizationId);
    const built = await buildContextSnapshotForMember(webDb, ctx, {
      contactId: sourceId,
      asOf: AS_OF,
    });
    const contactId = await seedEmpty(ctx.organizationId);

    // Snapshot válido da semântica anterior (context@1.0.0), forma que passa
    // nos checks da 0027, como único/último snapshot do contato.
    const oldPackage = structuredClone(built.package) as Record<string, unknown>;
    oldPackage['engineVersion'] = 'context@1.0.0';
    oldPackage['contactId'] = contactId;
    oldPackage['inputFingerprint'] = 'e'.repeat(64);
    const client = await appPool.connect();
    let oldId: string;
    try {
      await client.query(`select set_config('app.organization_id', $1, false)`, [
        ctx.organizationId,
      ]);
      const { rows } = await client.query<{ id: string }>(
        `insert into app.context_snapshots
           (organization_id, contact_id, engine_version, as_of, input_fingerprint,
            universe, stage, interruption, sufficiency_level, sufficiency_score,
            strategy, requires_human_review, package)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
         returning id`,
        [
          ctx.organizationId,
          contactId,
          'context@1.0.0',
          AS_OF.toISOString(),
          'e'.repeat(64),
          built.package.universe,
          built.package.stage,
          built.package.interruption,
          built.package.sufficiency.level,
          built.package.sufficiency.score,
          built.package.strategy,
          built.package.requiresHumanReview,
          JSON.stringify(oldPackage),
        ],
      );
      oldId = rows[0]!.id;
    } finally {
      await client.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
      client.release();
    }

    // Sem snapshot da versão corrente: null, nunca ZodError.
    await expect(getLatestContextSnapshotForMember(webDb, ctx, { contactId })).resolves.toBeNull();

    // O build substitui o antigo (supersedes) e o getLatest passa a lê-lo.
    const rebuilt = await buildContextSnapshotForMember(webDb, ctx, {
      contactId,
      asOf: AS_OF,
    });
    expect(rebuilt.reused).toBe(false);
    expect(rebuilt.package.engineVersion).toBe('context@1.1.0');
    const latest = await getLatestContextSnapshotForMember(webDb, ctx, { contactId });
    expect(latest?.snapshotId).toBe(rebuilt.snapshotId);
    const rows = await withOrgSql(ctx.organizationId, async (c) => {
      const { rows } = await c.query<{ supersedes_id: string | null }>(
        `select supersedes_id from app.context_snapshots where id = $1`,
        [rebuilt.snapshotId],
      );
      return rows;
    });
    expect(rows[0]!.supersedes_id).toBe(oldId);
  });

  it('erro tipado para contato inexistente', async () => {
    const { ctx } = await makeOrg();
    const err = await buildContextSnapshotForMember(webDb, ctx, {
      contactId: randomUUID(),
      asOf: AS_OF,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContextError);
    expect((err as ContextError).code).toBe('contact_not_found');
  });
});
