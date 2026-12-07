/**
 * Benchmark reproduzível do eraseContact (D12, D4) — PR 2.7c-1.
 *
 * Executa a operação REAL (mesmo caminho de serviço e banco da
 * implementação atual, com assinatura Ed25519 A2) em PostgreSQL 17 e mede
 * duração e contagens efetivamente reconhecidas pelo mecanismo D4.
 *
 * Provisionamento isolado: gera um par Ed25519 novo a cada execução
 * (nunca usa chaves de produção); a privada fica só no processo e a
 * pública é registrada como 'bench-k1' via migrador e removida ao final.
 *
 * Perfis (cada repetição semeia org + contato novos e independentes):
 *  - tipico: 3 canais, 3 permissões, 20 eventos, 30 observações, 1 negócio
 *    com empresa, 40 staging com identidade correspondente;
 *  - pesado-empresa: 5 canais, 10 permissões, 2.000 eventos, 2.000
 *    observações, 20 negócios com empresa, 5.000 staging (~9.035);
 *  - pesado-avulso: igual ao pesado, mas com 20 negócios SEM empresa
 *    (exercita dealsAnonymized / marca restrita por negócio);
 *  - external-ref: 2 canais, 4 permissões, 100 eventos, 100 observações,
 *    1 negócio com empresa, 1 sem empresa, 10 referências external_ref
 *    em 2 origens, 100 staging com identidade correspondente;
 *  - alto-volume: 5 canais, 10 permissões, 4.000 eventos, 4.000
 *    observações, 100 negócios com empresa, 100 sem empresa, 500
 *    external_ref em 2 origens, 11.000 staging (~19.715, 98,6% do teto
 *    de 20.000). Composição representativa: todas as categorias, com o
 *    caminho de marca (100 anonimizados) e o caminho external_ref (500)
 *    exercitados em escala;
 *  - alto-volume-sem-refs: diagnóstico (não é cenário obrigatório): mesmo
 *    volume do alto-volume, sem as 500 referências external_ref, para
 *    isolar o custo do laço de supressões por tupla.
 *  - contencao-breve: lock de identidade retido por ~1 s por outra sessão
 *    e liberado — mede a espera real e a conclusão da exclusão;
 *  - contencao-sustentada: lock retido durante toda a tentativa — mede o
 *    disparo do lock_timeout (5 s), o desfecho erasure_busy e a ausência
 *    de efeitos parciais.
 *
 * Erros e timeouts operacionais de uma repetição são registrados (com
 * comprovação de rollback integral) e a execução continua nas demais.
 *
 * Contagens: o script NÃO presume que linhas semeadas = registros
 * afetados. Ele compara as contagens devolvidas pelo mecanismo D4 com o
 * esperado por categoria e registra qualquer divergência como falha da
 * repetição. Permissões são semeadas 1 por par (canal, finalidade):
 * a cadeia por (destino, finalidade) limita o total a canais × 2.
 *
 * Limitações declaradas:
 *  - Duração por etapa não está disponível sem instrumentação invasiva:
 *    a exclusão é uma única instrução SQL; mede-se só o total.
 *  - A espera de lock "representativa" do cenário breve (~1 s) é um
 *    cenário desenhado (lock retido por uma transação curta concorrente),
 *    não uma medição de produção.
 *
 * Uso: DATABASE_URL_* do ambiente de teste +
 * `pnpm --filter @retorna/core bench:erasure`
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { createDatabase, withMember } from '@retorna/db';
import { parseSuppressionKeyring } from '@retorna/config';
import { createOrganization, type AuthenticatedUser } from '../src/tenancy';
import { eraseContact, ERASURE_LIMITS, publicKeyFromSeed, type ErasureCounts } from '../src/policy';

const REPS = 5;
const CONTENTION_REPS = 3;
const BRIEF_HOLD_MS = 1_000;

const appUrl = process.env['DATABASE_URL_APP']!;
const migrator = new pg.Pool({ connectionString: process.env['DATABASE_URL_MIGRATOR']! });
const webDb = createDatabase(appUrl, 'bench-erasure');
const ring = parseSuppressionKeyring(`v1:${Buffer.alloc(32, 77).toString('base64')}`, 'v1');

// Chave de assinatura EXCLUSIVA do benchmark (A2): par gerado por execução.
// A privada nunca sai do processo; só a pública vai ao banco, como 'bench-k1'.
const BENCH_SIGN_SEED = randomBytes(32);
process.env['ERASURE_SIGNING_KEY_ID'] = 'bench-k1';
process.env['ERASURE_SIGNING_PRIVATE_KEY'] = BENCH_SIGN_SEED.toString('base64');

const createdOrgs: string[] = [];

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

type ProfileSpec = {
  name: string;
  channels: [string, string][];
  purposes: string[];
  events: number;
  observations: number;
  companyDeals: number;
  anonDeals: number;
  externalRefs: { source: 'a' | 'b'; id: string }[];
  staging: number;
  /** Identidade do staging: e-mail/telefone/externalId da fonte A. */
  stagingIdentity: { emails: string[]; phones: string[]; externalId: string | null };
};

function expectedCounts(spec: ProfileSpec): ErasureCounts {
  return {
    channels: spec.channels.length,
    permissions: spec.channels.length * spec.purposes.length,
    timelineEvents: spec.events,
    observations: spec.observations,
    externalRefs: spec.externalRefs.length,
    dealsDetached: spec.companyDeals,
    dealsAnonymized: spec.anonDeals,
    stagingRows: spec.staging,
  };
}

const totalOf = (c: ErasureCounts): number =>
  c.channels +
  c.permissions +
  c.timelineEvents +
  c.observations +
  c.externalRefs +
  c.dealsDetached +
  c.dealsAnonymized +
  c.stagingRows;

async function seedProfile(orgId: string, userId: string, spec: ProfileSpec): Promise<string> {
  const { sourceA, sourceB, jobId } = await withMember(
    webDb,
    { organizationId: orgId, userId },
    async (tx) => {
      const { sql } = await import('drizzle-orm');
      const mkSource = async (name: string) => {
        const src = await tx.execute<{ id: string }>(sql`
          insert into app.data_sources (organization_id, type, name, created_by)
          values (${orgId}, 'csv', ${name}, ${userId}) returning id`);
        return src.rows[0]!.id;
      };
      const sourceA = await mkSource(`Bench ${spec.name} A ${randomUUID().slice(0, 8)}`);
      const sourceB = await mkSource(`Bench ${spec.name} B ${randomUUID().slice(0, 8)}`);
      const job = await tx.execute<{ id: string }>(sql`
        insert into app.import_jobs (organization_id, data_source_id, kind, status, created_by)
        values (${orgId}, ${sourceA}, 'contacts', 'uploading', ${userId}) returning id`);
      return { sourceA, sourceB, jobId: job.rows[0]!.id };
    },
  );
  return withOrg(orgId, async (c) => {
    const { rows: ct } = await c.query<{ id: string }>(
      `insert into app.contacts (organization_id, full_name, universe) values ($1, 'Bench', 'lead') returning id`,
      [orgId],
    );
    const contactId = ct[0]!.id;
    const channelIds: { id: string; channel: string }[] = [];
    for (const [channel, value] of spec.channels) {
      const { rows } = await c.query<{ id: string }>(
        `insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
         values ($1, $2, $3, $4) returning id`,
        [orgId, contactId, channel, value],
      );
      channelIds.push({ id: rows[0]!.id, channel });
    }
    for (const ch of channelIds) {
      for (const purpose of spec.purposes) {
        await c.query(
          `insert into app.communication_permissions
             (organization_id, contact_channel_id, channel, purpose, legal_basis, status, source, evidence, captured_at)
           values ($1, $2, $3, $4, 'consent', 'granted', 'csv_import', '{"kind":"csv_row"}'::jsonb, '2026-01-10T10:00:00Z')`,
          [orgId, ch.id, ch.channel, purpose],
        );
      }
    }
    await c.query(
      `insert into app.timeline_events (organization_id, contact_id, type, occurred_at, source, dedup_key, summary)
       select $1, $2, 'note', now(), 'csv_import', 'dk-' || g, 'x' from generate_series(1, $3) g`,
      [orgId, contactId, spec.events],
    );
    await c.query(
      `insert into app.field_observations (organization_id, contact_id, field, value, source)
       select $1, $2, 'full_name', '"Bench"'::jsonb, 'csv_import' from generate_series(1, $3)`,
      [orgId, contactId, spec.observations],
    );
    for (const ref of spec.externalRefs) {
      await c.query(
        `insert into app.external_refs (organization_id, data_source_id, entity_type, external_id, contact_id)
         values ($1, $2, 'contact', $3, $4)`,
        [orgId, ref.source === 'a' ? sourceA : sourceB, ref.id, contactId],
      );
    }
    if (spec.companyDeals > 0) {
      const { rows: co } = await c.query<{ id: string }>(
        `insert into app.companies (organization_id, name, name_normalized) values ($1, 'Co', 'co') returning id`,
        [orgId],
      );
      for (let i = 0; i < spec.companyDeals; i++) {
        await c.query(
          `insert into app.deals (organization_id, contact_id, company_id, title, status, amount, currency)
           values ($1, $2, $3, 'D', 'open', 10, 'BRL')`,
          [orgId, contactId, co[0]!.id],
        );
      }
    }
    for (let i = 0; i < spec.anonDeals; i++) {
      await c.query(
        `insert into app.deals (organization_id, contact_id, title, status, amount, currency)
         values ($1, $2, 'Avulso', 'open', 10, 'BRL')`,
        [orgId, contactId],
      );
    }
    const identity = {
      externalId: spec.stagingIdentity.externalId,
      emails: spec.stagingIdentity.emails,
      phones: spec.stagingIdentity.phones,
    };
    await c.query(
      `insert into app.import_rows (organization_id, import_job_id, row_number, raw, normalized, status)
       select $1, $2, g, '{"email":"b@x.com"}'::jsonb, $3, 'invalid'
         from generate_series(1, $4) g`,
      [orgId, jobId, JSON.stringify({ kind: 'contacts', identity }), spec.staging],
    );
    return contactId;
  });
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1]!;
}

type RepResult = {
  profile: string;
  rep: number;
  status: string;
  ms: number;
  counts: ErasureCounts | null;
  total: number;
  mismatch?: { field: keyof ErasureCounts; expected: number; actual: number }[];
  rollback?: {
    contact: number;
    deals: number;
    staging: number;
    suppressions: number;
    audit: number;
  };
};

/** Após erro/timeout, comprova rollback integral: tudo intacto, zero efeitos. */
async function verifyRollback(orgId: string, contactId: string): Promise<RepResult['rollback']> {
  const [contact, deals, staging, suppressions, audit] = await Promise.all([
    countInOrg(orgId, `select count(*)::int n from app.contacts where id = $1`, [contactId]),
    countInOrg(orgId, `select count(*)::int n from app.deals where contact_id = $1`, [contactId]),
    countInOrg(orgId, `select count(*)::int n from app.import_rows`, []),
    countInOrg(orgId, `select count(*)::int n from app.suppression_entries`, []),
    countInOrg(
      orgId,
      `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
      [],
    ),
  ]);
  return { contact, deals, staging, suppressions, audit };
}

async function runProfile(spec: ProfileSpec): Promise<RepResult[]> {
  const results: RepResult[] = [];
  const expected = expectedCounts(spec);
  for (let rep = 1; rep <= REPS; rep++) {
    const user: AuthenticatedUser = { id: randomUUID(), email: `bench-${randomUUID()}@x.test` };
    const org = await createOrganization(
      webDb,
      user,
      { name: 'Bench Org', timezone: 'America/Sao_Paulo' },
      { allowedEmails: [user.email] },
    );
    createdOrgs.push(org.organizationId);
    const ctx = { organizationId: org.organizationId, userId: user.id };
    const contactId = await seedProfile(org.organizationId, user.id, spec);
    const t0 = performance.now();
    let out: Awaited<ReturnType<typeof eraseContact>>;
    try {
      out = await eraseContact(webDb, ctx, ring, {
        contactId,
        reasonCode: 'internal_review',
      });
    } catch (e) {
      // Timeout/erro operacional: registra a repetição e comprova o rollback
      // integral em vez de abortar a execução.
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      const rollback = await verifyRollback(org.organizationId, contactId);
      results.push({
        profile: spec.name,
        rep,
        status: `error:${e instanceof Error ? e.name : 'unknown'}`,
        ms,
        counts: null,
        total: 0,
        ...(rollback ? { rollback } : {}),
      });
      continue;
    }
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    if (out.status !== 'erased') {
      results.push({ profile: spec.name, rep, status: out.status, ms, counts: null, total: 0 });
      continue;
    }
    const mismatch = (Object.keys(expected) as (keyof ErasureCounts)[])
      .filter((k) => out.counts[k] !== expected[k])
      .map((k) => ({ field: k, expected: expected[k], actual: out.counts[k] }));
    results.push({
      profile: spec.name,
      rep,
      status: mismatch.length > 0 ? 'count_mismatch' : 'erased',
      ms,
      counts: out.counts,
      total: totalOf(out.counts),
      ...(mismatch.length > 0 ? { mismatch } : {}),
    });
  }
  return results;
}

async function countInOrg(orgId: string, sqlText: string, params: unknown[]): Promise<number> {
  return withOrg(orgId, async (c) => {
    const { rows } = await c.query<{ n: number }>(sqlText, params as never[]);
    return rows[0]!.n;
  });
}

async function runContention(): Promise<RepResult[]> {
  const results: RepResult[] = [];
  const email = 'lock@x.com';
  const lockExpr = `hashtext('import:email:${email}')`;
  for (const mode of ['breve', 'sustentada'] as const) {
    for (let rep = 1; rep <= CONTENTION_REPS; rep++) {
      const user: AuthenticatedUser = { id: randomUUID(), email: `bench-${randomUUID()}@x.test` };
      const org = await createOrganization(
        webDb,
        user,
        { name: 'Bench Org', timezone: 'America/Sao_Paulo' },
        { allowedEmails: [user.email] },
      );
      createdOrgs.push(org.organizationId);
      const ctx = { organizationId: org.organizationId, userId: user.id };
      const contactId = await seedProfile(org.organizationId, user.id, {
        name: 'contencao',
        channels: [['email', email]],
        purposes: ['commercial_reactivation'],
        events: 1,
        observations: 1,
        companyDeals: 0,
        anonDeals: 1,
        externalRefs: [],
        staging: 2,
        stagingIdentity: { emails: [email], phones: [], externalId: null },
      });
      const holder = new pg.Client({ connectionString: process.env['DATABASE_URL_MIGRATOR']! });
      await holder.connect();
      try {
        await holder.query(`select pg_advisory_lock(${lockExpr})`);
        const t0 = performance.now();
        const pending = eraseContact(webDb, ctx, ring, {
          contactId,
          reasonCode: 'internal_review',
        });
        if (mode === 'breve') {
          await new Promise((r) => setTimeout(r, BRIEF_HOLD_MS));
          await holder.query(`select pg_advisory_unlock(${lockExpr})`);
        }
        const out = await pending;
        const ms = Math.round((performance.now() - t0) * 10) / 10;
        if (mode === 'breve') {
          results.push({
            profile: 'contencao-breve',
            rep,
            status: out.status,
            ms,
            counts: out.status === 'erased' ? out.counts : null,
            total: out.status === 'erased' ? totalOf(out.counts) : 0,
          });
        } else {
          // Sustentada: espera o lock_timeout, desfecho erasure_busy, zero efeitos.
          const intact =
            (await countInOrg(
              org.organizationId,
              `select count(*)::int n from app.contacts where id = $1`,
              [contactId],
            )) === 1 &&
            (await countInOrg(
              org.organizationId,
              `select count(*)::int n from app.deals where contact_id = $1`,
              [contactId],
            )) === 1 &&
            (await countInOrg(
              org.organizationId,
              `select count(*)::int n from app.import_rows`,
              [],
            )) === 2 &&
            (await countInOrg(
              org.organizationId,
              `select count(*)::int n from app.suppression_entries`,
              [],
            )) === 0 &&
            (await countInOrg(
              org.organizationId,
              `select count(*)::int n from app.audit_log where action = 'contact.erased'`,
              [],
            )) === 0;
          results.push({
            profile: 'contencao-sustentada',
            rep,
            status:
              out.status === 'erasure_busy' && intact
                ? 'erasure_busy'
                : `unexpected:${out.status}:intact=${intact}`,
            ms,
            counts: null,
            total: 0,
          });
          await holder.query(`select pg_advisory_unlock(${lockExpr})`);
          // Limpeza + prova de saúde do pool: exclusão normal deve concluir.
          const cleanup = await eraseContact(webDb, ctx, ring, {
            contactId,
            reasonCode: 'internal_review',
          });
          if (cleanup.status !== 'erased') {
            results.push({
              profile: 'contencao-sustentada-limpeza',
              rep,
              status: `cleanup_failed:${cleanup.status}`,
              ms: 0,
              counts: null,
              total: 0,
            });
          }
        }
      } finally {
        await holder.end().catch(() => null);
      }
    }
  }
  return results;
}

async function cleanup(): Promise<void> {
  const summary: Record<string, number> = {};
  const c = await migrator.connect();
  try {
    await c.query(`delete from ops.erasure_signing_keys where key_id = 'bench-k1'`);
    summary['signing_key_bench-k1'] = 1;
  } catch (e) {
    console.info(JSON.stringify({ cleanup_warning: 'signing_key', error: String(e) }));
  } finally {
    c.release();
  }
  for (const orgId of createdOrgs) {
    try {
      const counts = await withOrg(orgId, async (cl) => {
        const out: Record<string, number> = {};
        for (const [label, sqlText] of [
          ['suppression_entries', `delete from app.suppression_entries where organization_id = $1`],
          ['audit_log', `delete from app.audit_log where organization_id = $1`],
          ['contact_channels', `delete from app.contact_channels where organization_id = $1`],
          ['deals', `delete from app.deals where organization_id = $1`],
          ['contacts', `delete from app.contacts where organization_id = $1`],
          ['import_rows', `delete from app.import_rows where organization_id = $1`],
          ['import_jobs', `delete from app.import_jobs where organization_id = $1`],
          ['companies', `delete from app.companies where organization_id = $1`],
          ['data_sources', `delete from app.data_sources where organization_id = $1`],
          ['memberships', `delete from app.memberships where organization_id = $1`],
          ['organizations', `delete from app.organizations where id = $1`],
        ] as const) {
          const r = await cl.query(sqlText, [orgId]);
          out[label] = r.rowCount ?? 0;
        }
        return out;
      });
      for (const [k, v] of Object.entries(counts)) summary[k] = (summary[k] ?? 0) + v;
    } catch (e) {
      console.info(JSON.stringify({ cleanup_warning: 'org', orgId, error: String(e) }));
    }
  }
  console.info(JSON.stringify({ cleanup: summary }));
}

const PROFILES: ProfileSpec[] = [
  {
    name: 'tipico',
    channels: [
      ['email', 't1@x.com'],
      ['whatsapp', '+5511900000009'],
      ['phone', '+5511900000008'],
    ],
    purposes: ['commercial_reactivation'],
    events: 20,
    observations: 30,
    companyDeals: 1,
    anonDeals: 0,
    externalRefs: [],
    staging: 40,
    stagingIdentity: { emails: ['t1@x.com'], phones: ['+5511900000008'], externalId: null },
  },
  {
    name: 'pesado-empresa',
    channels: [
      ['email', 'b1@x.com'],
      ['email', 'b2@x.com'],
      ['whatsapp', '+5511900000001'],
      ['phone', '+5511900000002'],
      ['phone', '+551133334444'],
    ],
    purposes: ['commercial_reactivation', 'service_followup'],
    events: 2000,
    observations: 2000,
    companyDeals: 20,
    anonDeals: 0,
    externalRefs: [],
    staging: 5000,
    stagingIdentity: { emails: ['b1@x.com'], phones: ['+5511900000001'], externalId: null },
  },
  {
    name: 'pesado-avulso',
    channels: [
      ['email', 'b1@x.com'],
      ['email', 'b2@x.com'],
      ['whatsapp', '+5511900000001'],
      ['phone', '+5511900000002'],
      ['phone', '+551133334444'],
    ],
    purposes: ['commercial_reactivation', 'service_followup'],
    events: 2000,
    observations: 2000,
    companyDeals: 0,
    anonDeals: 20,
    externalRefs: [],
    staging: 5000,
    stagingIdentity: { emails: ['b1@x.com'], phones: ['+5511900000001'], externalId: null },
  },
  {
    name: 'external-ref',
    channels: [
      ['email', 'e1@x.com'],
      ['phone', '+5511900000010'],
    ],
    purposes: ['commercial_reactivation', 'service_followup'],
    events: 100,
    observations: 100,
    companyDeals: 1,
    anonDeals: 1,
    externalRefs: [
      ...Array.from({ length: 5 }, (_, i) => ({ source: 'a' as const, id: `CRM-A-${i}` })),
      ...Array.from({ length: 5 }, (_, i) => ({ source: 'b' as const, id: `CRM-B-${i}` })),
    ],
    staging: 100,
    stagingIdentity: { emails: ['e1@x.com'], phones: ['+5511900000010'], externalId: 'CRM-A-0' },
  },
  {
    name: 'alto-volume',
    channels: [
      ['email', 'hv1@x.com'],
      ['email', 'hv2@x.com'],
      ['whatsapp', '+5511900000021'],
      ['phone', '+5511900000022'],
      ['phone', '+551133334444'],
    ],
    purposes: ['commercial_reactivation', 'service_followup'],
    events: 4000,
    observations: 4000,
    companyDeals: 100,
    anonDeals: 100,
    externalRefs: [
      ...Array.from({ length: 250 }, (_, i) => ({ source: 'a' as const, id: `HV-A-${i}` })),
      ...Array.from({ length: 250 }, (_, i) => ({ source: 'b' as const, id: `HV-B-${i}` })),
    ],
    staging: 11000,
    stagingIdentity: { emails: ['hv1@x.com'], phones: ['+5511900000021'], externalId: 'HV-A-0' },
  },
  {
    // Diagnóstico (não é cenário obrigatório): mesmo volume, sem as 500
    // referências external_ref, para isolar o custo do laço de supressões.
    name: 'alto-volume-sem-refs',
    channels: [
      ['email', 'hv1@x.com'],
      ['email', 'hv2@x.com'],
      ['whatsapp', '+5511900000021'],
      ['phone', '+5511900000022'],
      ['phone', '+551133334444'],
    ],
    purposes: ['commercial_reactivation', 'service_followup'],
    events: 4000,
    observations: 4000,
    companyDeals: 100,
    anonDeals: 100,
    externalRefs: [],
    staging: 11000,
    stagingIdentity: { emails: ['hv1@x.com'], phones: ['+5511900000021'], externalId: null },
  },
];

async function main() {
  const { rows: ver } = await migrator.query<{ version: string }>(`select version() as version`);
  const pgVersion = ver[0]!.version;
  console.info(JSON.stringify({ environment: { postgres: pgVersion, limits: ERASURE_LIMITS } }));
  const keyClient = await migrator.connect();
  try {
    await keyClient.query(`delete from ops.erasure_signing_keys where key_id = 'bench-k1'`);
    await keyClient.query(
      `insert into ops.erasure_signing_keys (key_id, public_key, status) values ('bench-k1', $1, 'current')`,
      [publicKeyFromSeed(BENCH_SIGN_SEED)],
    );
  } finally {
    keyClient.release();
  }
  const all: RepResult[] = [];
  try {
    for (const spec of PROFILES) {
      const reps = await runProfile(spec);
      for (const r of reps) console.info(JSON.stringify(r));
      all.push(...reps);
    }
    const contention = await runContention();
    for (const r of contention) console.info(JSON.stringify(r));
    all.push(...contention);
  } finally {
    await cleanup();
  }
  // Resumo: p50/p95 por perfil (nearest-rank; p95 com n=5 é o near-max).
  const byProfile = new Map<string, RepResult[]>();
  for (const r of all) {
    if (!byProfile.has(r.profile)) byProfile.set(r.profile, []);
    byProfile.get(r.profile)!.push(r);
  }
  const lines: string[] = [
    '| Perfil | n | total afetado | min | p50 | p95 | max | desfechos |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const [profile, reps] of byProfile) {
    const ms = reps.map((r) => r.ms).sort((a, b) => a - b);
    const totals = [...new Set(reps.map((r) => r.total))].join('/');
    const outcomes = [...new Set(reps.map((r) => r.status))].join('/');
    lines.push(
      `| ${profile} | ${reps.length} | ${totals} | ${ms[0]} | ${percentile(ms, 50)} | ${percentile(ms, 95)} | ${ms[ms.length - 1]} | ${outcomes} |`,
    );
  }
  console.info(lines.join('\n'));
  console.info(JSON.stringify({ summary: Object.fromEntries(byProfile) }));
  await webDb.$client.end();
  await migrator.end();
}

await main();
