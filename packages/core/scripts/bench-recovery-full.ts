/**
 * Benchmark do cálculo COMPLETO da Etapa 2.9 (D-6): monta lista ponta a
 * ponta (elegibilidade em lote + snapshot de contexto por contato +
 * prioridade + upsert de candidatos) com universos sintéticos de 1.000 e
 * 5.000 contatos elegíveis, contra um Postgres descartável.
 *
 * Uso (banco descartável com bootstrap + migrations aplicadas):
 *   DATABASE_URL_APP=... DATABASE_URL_MIGRATOR=... \
 *     pnpm --filter @retorna/core bench:recovery-full
 * Nunca rode contra banco com dados reais: cria organizações sintéticas.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDatabase } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization } from '../src/tenancy';
import { calculateRecoveryList, createRecoveryList } from '../src/recovery';

const appUrl = process.env['DATABASE_URL_APP'];
const migratorUrl = process.env['DATABASE_URL_MIGRATOR'];
if (!appUrl || !migratorUrl) {
  throw new Error('DATABASE_URL_APP e DATABASE_URL_MIGRATOR são obrigatórias (banco descartável).');
}
const webDb = createDatabase(appUrl, 'bench-recovery-full');
const migrator = new pg.Pool({ connectionString: migratorUrl });
const ring = parseSuppressionKeyring(`v1:${Buffer.alloc(32, 41).toString('base64')}`, 'v1');
const AS_OF = new Date('2026-12-12T12:00:00.000Z');

async function seed(orgId: string, size: number) {
  const client = await migrator.connect();
  try {
    await client.query(`select set_config('app.organization_id', $1, false)`, [orgId]);
    await client.query(
      `insert into app.contacts (organization_id, full_name, universe)
       select $1, 'Bench ' || g, 'lead' from generate_series(1, $2) g`,
      [orgId, size],
    );
    await client.query(
      `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
       select $1, id, 'email', 'bench-' || id || '@x.test' from app.contacts
        where organization_id = $1`,
      [orgId],
    );
    await client.query(
      `insert into app.communication_permissions
         (organization_id, contact_channel_id, channel, purpose, legal_basis, status,
          source, evidence, captured_at)
       select $1, id, 'email', 'commercial_reactivation', 'consent', 'granted',
              'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z'
         from app.contact_channels where organization_id = $1`,
      [orgId],
    );
    await client.query(
      `insert into app.deals
         (organization_id, contact_id, stage, status, amount, currency, product_names, opened_at)
       select $1, id, 'proposal', 'open', 1000 + (row_number() over ()) * 10, 'BRL',
              array['Plano Pro'], '2026-11-01T00:00:00Z'
         from app.contacts where organization_id = $1`,
      [orgId],
    );
    await client.query(
      `insert into app.timeline_events
         (organization_id, contact_id, type, direction, occurred_at, sensitivity, source, dedup_key)
       select $1, id, 'message', 'inbound', '2026-11-20T00:00:00Z', 'normal',
              'csv_import', id::text
         from app.contacts where organization_id = $1`,
      [orgId],
    );
  } finally {
    client.release();
  }
}

for (const size of [1000, 5000]) {
  const user = { id: randomUUID(), email: `bench-${size}-${randomUUID()}@x.test` };
  const org = await createOrganization(
    webDb,
    user,
    { name: `Bench Recovery ${size}`, timezone: 'America/Sao_Paulo' },
    { allowedEmails: [user.email] },
  );
  const ctx = { organizationId: org.organizationId, userId: user.id };
  await seed(org.organizationId, size);
  const list = await createRecoveryList(webDb, ctx, {
    name: `Bench ${size}`,
    universe: 'lead',
    channels: ['email'],
  });
  const start = performance.now();
  const summary = await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
  const ms = performance.now() - start;
  console.info(
    `${size} contatos: ${ms.toFixed(0)} ms (${(ms / size).toFixed(2)} ms/contato) ` +
      `elegíveis=${summary.counts.eligible}/${summary.counts.total}`,
  );
  // Recálculo (snapshots em dedupe) para separar custo frio × quente.
  const start2 = performance.now();
  await calculateRecoveryList(webDb, ctx, ring, list.id, { asOf: AS_OF });
  console.info(`${size} contatos (recálculo): ${(performance.now() - start2).toFixed(0)} ms`);
}
await Promise.allSettled([webDb.$client.end(), migrator.end()]);
