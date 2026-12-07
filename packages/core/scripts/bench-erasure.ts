/**
 * Benchmark reproduzível do eraseContact (D12, D4) — PR 2.7c-1.
 *
 * Semeia dois perfis e mede a operação real (web, withMember):
 *  - típico: 3 canais, 3 permissões, 20 eventos, 30 observações, 1 negócio,
 *    40 linhas de staging;
 *  - pesado: 5 canais, 250 permissões, 2.000 eventos, 2.000 observações,
 *    20 negócios, 5.000 linhas de staging (~9.275 registros afetados).
 * Uso: DATABASE_URL_* do ambiente de teste + `pnpm --filter @retorna/core exec tsx scripts/bench-erasure.ts`
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { eraseContact } from '../src/policy';

const appUrl = process.env['DATABASE_URL_APP']!;
const migrator = new pg.Pool({ connectionString: process.env['DATABASE_URL_MIGRATOR']! });
const webDb = createDatabase(appUrl, 'bench-erasure');
const ring = parseSuppressionKeyring(`v1:${Buffer.alloc(32, 77).toString('base64')}`, 'v1');

async function withOrg<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await migrator.connect();
  try {
    await c.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await c.query(`select set_config('app.user_id', $1, false)`, [randomUUID()]);
    return await fn(c);
  } finally {
    await c.query(`select set_config('app.organization_id', '', false)`).catch(() => null);
    c.release();
  }
}

async function seedHeavy(orgId: string, userId: string, heavy: boolean): Promise<string> {
  const { sourceId, jobId } = await withMember(
    webDb,
    { organizationId: orgId, userId },
    async (tx) => {
      const { sql } = await import('drizzle-orm');
      const src = await tx.execute<{ id: string }>(sql`
      insert into app.data_sources (organization_id, type, name, created_by)
      values (${orgId}, 'csv', ${'Bench ' + randomUUID().slice(0, 8)}, ${userId}) returning id`);
      const job = await tx.execute<{ id: string }>(sql`
      insert into app.import_jobs (organization_id, data_source_id, kind, status, created_by)
      values (${orgId}, ${src.rows[0]!.id}, 'contacts', 'uploading', ${userId}) returning id`);
      return { sourceId: src.rows[0]!.id, jobId: job.rows[0]!.id };
    },
  );
  return withOrg(orgId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe) values ($1, 'Bench', 'lead') returning id`,
      [orgId],
    );
    const contactId = ct[0]!.id;
    const channels: string[] = [];
    const defs: [string, string][] = heavy
      ? [
          ['email', 'b1@x.com'],
          ['email', 'b2@x.com'],
          ['whatsapp', '+5511900000001'],
          ['phone', '+5511900000002'],
          ['phone', '+551133334444'],
        ]
      : [
          ['email', 't1@x.com'],
          ['whatsapp', '+5511900000009'],
          ['phone', '+5511900000008'],
        ];
    for (const [channel, value] of defs) {
      const { rows } = await c.query<{ id: string }>(
        `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
         values ($1, $2, $3, $4) returning id`,
        [orgId, contactId, channel, value],
      );
      channels.push(rows[0]!.id);
    }
    const perms = heavy ? 250 : 3;
    for (let i = 0; i < perms; i++) {
      await c
        .query(
          `insert into app.communication_permissions
           (organization_id, contact_channel_id, channel, purpose, legal_basis, status, source, evidence, captured_at)
         values ($1, $2, 'email', $3, 'consent', 'granted', 'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
          [
            orgId,
            channels[i % channels.length],
            i % 2 ? 'service_followup' : 'commercial_reactivation',
          ],
        )
        .catch(() => null); // cadeias por (destino, finalidade): excedentes colidem e são ignorados
    }
    const events = heavy ? 2000 : 20;
    await c.query(
      `insert into app.timeline_events (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
       select $1, $2, 'note', now(), 'csv_import', 'dk-' || g, 'x' from generate_series(1, $3) g`,
      [orgId, contactId, events],
    );
    const obs = heavy ? 2000 : 30;
    await c.query(
      `insert into app.field_observations (organization_id, contact_id, field, value, source)
       select $1, $2, 'full_name', '"Bench"'::jsonb, 'csv_import' from generate_series(1, $3)`,
      [orgId, contactId, obs],
    );
    const deals = heavy ? 20 : 1;
    const { rows: co } = await c.query<{ id: string }>(
      `insert into app.companies (organization_id, name, name_normalized) values ($1, 'Co', 'co') returning id`,
      [orgId],
    );
    for (let i = 0; i < deals; i++) {
      await c.query(
        `insert into app.deals (organization_id, contact_id, company_id, title, status, amount, currency)
         values ($1, $2, $3, 'D', 'open', 10, 'BRL')`,
        [orgId, contactId, co[0]!.id],
      );
    }
    const rowsN = heavy ? 5000 : 40;
    await c.query(
      `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
       select $1, $2, g, '{"email":"b1@x.com"}'::jsonb,
              '{"kind":"contacts","identity":{"externalId":null,"emails":["b1@x.com"],"phones":[]}}'::jsonb,
              'invalid'
         from generate_series(1, $3) g`,
      [orgId, jobId, rowsN],
    );
    void sourceId;
    return contactId;
  });
}

async function main() {
  for (const heavy of [false, true]) {
    const user: AuthenticatedUser = { id: randomUUID(), email: `bench-${randomUUID()}@x.test` };
    const org = await createOrganization(
      webDb,
      user,
      { name: 'Bench Org', timezone: 'America/Sao_Paulo' },
      { allowedEmails: [user.email] },
    );
    const ctx = { organizationId: org.organizationId, userId: user.id };
    const contactId = await seedHeavy(org.organizationId, user.id, heavy);
    const t0 = Date.now();
    const out = await eraseContact(webDb, ctx, ring, { contactId, reasonCode: 'internal_review' });
    const ms = Date.now() - t0;
    console.info(
      JSON.stringify({
        profile: heavy ? 'pesado' : 'tipico',
        status: out.status,
        ms,
        ...(out.status === 'erased' ? { counts: out.counts } : {}),
      }),
    );
  }
  await webDb.$client.end();
  await migrator.end();
}

await main();
