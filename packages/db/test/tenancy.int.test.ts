import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import {
  MembershipError,
  TenantContextError,
  withMember,
  withTenant,
  withUser,
  type Tx,
} from '../src/tenant';
import { insert, randomSha, seedCanonical, seedPolicy } from './canonical-seed';
import { expectDbError } from './db-error';
import { urls } from './env';

const app = createDatabase(urls.app, 'test-tenancy-app');
const worker = createDatabase(urls.worker, 'test-tenancy-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });

const orgA = randomUUID();
const orgB = randomUUID();
const userA = randomUUID(); // owner de A
const userB = randomUUID(); // owner de B
const userC = randomUUID(); // viewer de A, sem acesso a B
const userS = randomUUID(); // membro suspenso de A

async function createOrg(orgId: string, ownerId: string) {
  await withTenant(
    app,
    orgId,
    async (tx) => {
      await tx.execute(sql`insert into app.organizations (id, name, timezone, created_by)
                           values (${orgId}, ${'Org ' + orgId.slice(0, 4)}, 'America/Sao_Paulo', ${ownerId})`);
      await tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role)
                           values (${orgId}, ${ownerId}, ${ownerId + '@x.test'}, 'owner')`);
    },
    { userId: ownerId },
  );
}

/** Uma linha "de B" por tabela, para popular B e para tentativas a partir de A. */
const rowFor: Record<string, (org: string, actor: string) => SQL> = {
  organizations: (org, actor) =>
    sql`insert into app.organizations (id, name, timezone, created_by) values (${org}, 'x', 'UTC', ${actor})`,
  memberships: (org) =>
    sql`insert into app.memberships (organization_id, user_id, email, role)
        values (${org}, ${randomUUID()}, ${randomUUID() + '@x.test'}, 'viewer')`,
  invitations: (org, actor) =>
    sql`insert into app.invitations (organization_id, email, role, token_hash, expires_at, invited_by)
        values (${org}, ${randomUUID() + '@x.test'}, 'viewer', ${randomUUID()}, now() + interval '1 day', ${actor})`,
  audit_log: (org, actor) =>
    sql`insert into app.audit_log (organization_id, actor_type, actor_id, action)
        values (${org}, 'user', ${actor}, 'test.seed')`,
  // Etapa 2. Tabelas que a web grava: o pai é criado na mesma instrução (CTE), então a
  // recusa vem da RLS da organização, não de FK. As demais a web não grava (privilégio).
  data_sources: (org, actor) =>
    sql`insert into app.data_sources (organization_id, type, name, created_by)
        values (${org}, 'csv', ${randomUUID()}, ${actor})`,
  mapping_profiles: (org, actor) =>
    sql`with ds as (insert into app.data_sources (organization_id, type, name, created_by)
                    values (${org}, 'csv', ${randomUUID()}, ${actor}) returning id)
        insert into app.mapping_profiles (organization_id, data_source_id, kind, name)
        select ${org}, id, 'contacts', 'x' from ds`,
  import_jobs: (org, actor) =>
    sql`with ds as (insert into app.data_sources (organization_id, type, name, created_by)
                    values (${org}, 'csv', ${randomUUID()}, ${actor}) returning id)
        insert into app.import_jobs (organization_id, data_source_id, kind, created_by)
        select ${org}, id, 'contacts', ${actor} from ds`,
  import_files: (org, actor) =>
    sql`with ds as (insert into app.data_sources (organization_id, type, name, created_by)
                    values (${org}, 'csv', ${randomUUID()}, ${actor}) returning id),
             j as (insert into app.import_jobs (organization_id, data_source_id, kind, created_by)
                   select ${org}, id, 'contacts', ${actor} from ds returning id)
        insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
        select ${org}, id, 1, '\\x00'::bytea, 1 from j`,
  import_rows: (org) =>
    insert('import_rows', {
      organization_id: org,
      import_job_id: randomUUID(),
      row_number: 1,
      raw: '{}',
    }),
  external_refs: (org) =>
    insert('external_refs', {
      organization_id: org,
      data_source_id: randomUUID(),
      entity_type: 'contact',
      external_id: 'x',
      contact_id: randomUUID(),
    }),
  companies: (org) =>
    insert('companies', { organization_id: org, name: 'x', name_normalized: 'x' }),
  contacts: (org) => insert('contacts', { organization_id: org, universe: 'lead' }),
  contact_channels: (org) =>
    insert('contact_channels', {
      organization_id: org,
      contact_id: randomUUID(),
      channel: 'email',
      value_normalized: 'x@exemplo.test',
    }),
  deals: (org) => insert('deals', { organization_id: org, contact_id: randomUUID() }),
  timeline_events: (org) =>
    insert('timeline_events', {
      organization_id: org,
      contact_id: randomUUID(),
      type: 'note',
      occurred_at: '2026-01-01T00:00:00Z',
      source: 'csv',
      dedup_key: randomUUID(),
    }),
  field_observations: (org) =>
    insert('field_observations', {
      organization_id: org,
      contact_id: randomUUID(),
      field: 'x',
      source: 'csv',
    }), // PR 2.3. Atestado: a web grava; a cadeia fonte → job com hash → atestado nasce na mesma
  // instrução, então a recusa vem da RLS. Permissões e supressões: a web não grava.
  permission_attestations: (org, actor) => {
    const sha = randomSha();
    return sql`with ds as (insert into app.data_sources (organization_id, type, name, created_by)
                           values (${org}, 'csv', ${randomUUID()}, ${actor}) returning id),
                    j as (insert into app.import_jobs
                            (organization_id, data_source_id, kind, file_sha256, status, created_by)
                          select ${org}, id, 'contacts', ${sha}, 'queued', ${actor} from ds returning id)
               insert into app.permission_attestations
                 (organization_id, import_job_id, file_sha256, row_scope, channels, purpose,
                  legal_basis, source_description, evidence_refs, declaration_text_version,
                  declaration_text_sha256, attested_by, attester_role, reauthenticated_at)
               select ${org}, id, ${sha}, '{"type":"all"}', '{email}', 'commercial_reactivation',
                      'consent', 'x', '["x"]', 'v1', ${'a'.repeat(64)}, ${actor}, 'owner', now()
               from j`;
  },
  // PR 2.5a. Declaração: a web grava; a cadeia fonte → job com hash → declaração nasce
  // na mesma instrução, então a recusa vem da RLS (como no atestado).
  import_declarations: (org, actor) => {
    const sha = randomSha();
    return sql`with ds as (insert into app.data_sources (organization_id, type, name, created_by)
                           values (${org}, 'csv', ${randomUUID()}, ${actor}) returning id),
                    j as (insert into app.import_jobs
                            (organization_id, data_source_id, kind, file_sha256, status, created_by)
                          select ${org}, id, 'contacts', ${sha}, 'queued', ${actor} from ds returning id)
               insert into app.import_declarations
                 (organization_id, import_job_id, file_sha256, column_map, declared_by,
                  declarant_role, declaration_text_version, declaration_text_sha256)
               select ${org}, id, ${sha}, '{}', ${actor}, 'owner', 'v1', ${'b'.repeat(64)}
               from j`;
  },
  communication_permissions: (org) =>
    insert('communication_permissions', {
      organization_id: org,
      contact_channel_id: randomUUID(),
      channel: 'email',
      purpose: 'commercial_reactivation',
      status: 'revoked',
      source: 'manual',
      revocation_source: 'x',
    }),
  suppression_entries: (org) =>
    insert('suppression_entries', {
      organization_id: org,
      channel: 'email',
      purpose: 'commercial_reactivation',
      value_kind: 'email',
      value_hmac: Buffer.alloc(32, 1),
      key_version: 'v1',
      reason: 'manual',
      source: 'x',
    }),
  // Etapa 2.7c-3, M1. Intenção de expurgo: a web grava; a cadeia fonte → job →
  // intenção nasce na mesma instrução, então a recusa vem da RLS (como no
  // atestado). A web não tem UPDATE nem DELETE na tabela.
  file_purge_intents: (org, actor) =>
    sql`with ds as (insert into app.data_sources (organization_id, type, name, created_by)
                    values (${org}, 'csv', ${randomUUID()}, ${actor}) returning id),
             j as (insert into app.import_jobs (organization_id, data_source_id, kind, created_by)
                   select ${org}, id, 'contacts', ${actor} from ds returning id)
        insert into app.file_purge_intents
          (organization_id, import_job_id, source, staging_rows_matched, files_present)
        select ${org}, id, 'erasure', 1, 1 from j`,
  // Etapa 2.7c-5. Solicitação de exclusão assíncrona: a web grava (INSERT
  // sob RLS da org); contact_id sem FK por desenho.
  erasure_requests: (org, actor) =>
    sql`insert into app.erasure_requests
          (organization_id, contact_id, requested_by, reason_code, counts)
        values (${org}, ${randomUUID()}, ${actor}, 'titular_request', '{}'::jsonb)`,
  // Etapa 2.9. Lista de reativação e candidato: a web grava (INSERT sob RLS
  // da org); a cadeia lista → candidato nasce na mesma instrução, então a
  // recusa a partir de A vem da RLS. Worker/monitor sem acesso.
  recovery_lists: (org, actor) =>
    sql`insert into app.recovery_lists
          (organization_id, name, universe, purpose, channels, created_by)
        values (${org}, 'x', 'lead', 'commercial_reactivation', '{email}', ${actor})`,
  recovery_candidates: (org, actor) =>
    sql`with l as (insert into app.recovery_lists
                     (organization_id, name, universe, purpose, channels, created_by)
                   values (${org}, 'x', 'lead', 'commercial_reactivation', '{email}', ${actor})
                   returning id)
        insert into app.recovery_candidates
          (organization_id, list_id, contact_id, eligibility_result,
           eligibility_reason, evaluated_at)
        select ${org}, id, ${randomUUID()}, 'ineligible', 'no_channel', now() from l`,
  // Fase WhatsApp. Abordagem e mensagem: a web grava; a cadeia lista →
  // contato → canal whatsapp → abordagem nasce na mesma instrução, então a
  // recusa a partir de A vem da RLS/privilégio. Worker/monitor sem acesso.
  whatsapp_approaches: (org, actor) =>
    sql`with l as (insert into app.recovery_lists
                     (organization_id, name, universe, purpose, channels, created_by)
                   values (${org}, 'x', 'lead', 'commercial_reactivation', '{whatsapp}', ${actor})
                   returning id),
             ct as (insert into app.contacts (organization_id, universe)
                    values (${org}, 'lead') returning id),
             ch as (insert into app.contact_channels
                      (organization_id, contact_id, channel, value_normalized)
                    select ${org}, id, 'whatsapp', ${'+55119' + String(Math.floor(10000000 + Math.random() * 89999999))}
                      from ct returning id, contact_id)
        insert into app.whatsapp_approaches
          (organization_id, list_id, contact_id, contact_channel_id, channel, created_by)
        select ${org}, l.id, ch.contact_id, ch.id, 'whatsapp', ${actor} from l, ch`,
  whatsapp_messages: (org, actor) =>
    sql`with l as (insert into app.recovery_lists
                     (organization_id, name, universe, purpose, channels, created_by)
                   values (${org}, 'x', 'lead', 'commercial_reactivation', '{whatsapp}', ${actor})
                   returning id),
             ct as (insert into app.contacts (organization_id, universe)
                    values (${org}, 'lead') returning id),
             ch as (insert into app.contact_channels
                      (organization_id, contact_id, channel, value_normalized)
                    select ${org}, id, 'whatsapp', ${'+55119' + String(Math.floor(10000000 + Math.random() * 89999999))}
                      from ct returning id, contact_id),
             ap as (insert into app.whatsapp_approaches
                      (organization_id, list_id, contact_id, contact_channel_id, channel, created_by)
                    select ${org}, l.id, ch.contact_id, ch.id, 'whatsapp', ${actor}
                      from l, ch returning id)
        insert into app.whatsapp_messages
          (organization_id, approach_id, direction, cadence_step, body, status,
           idempotency_key, created_by)
        select ${org}, id, 'outbound', 1, 'x', 'blocked', ${randomUUID()}, ${actor} from ap`,
  // Pacote C. Evento inbound staged: a web insere sob RLS da org;
  // worker lê/apaga, monitor sem acesso.
  whatsapp_inbound_events: (org) =>
    sql`insert into app.whatsapp_inbound_events
          (organization_id, provider, provider_message_id, phone, body)
        values (${org}, 'fake', ${randomUUID()}, '+5511999990000', 'oi')`,
  // Diagnóstico + bot: plano nasce da lista da própria org sob RLS.
  diagnosis_plans: (org, actor) =>
    sql`with l as (insert into app.recovery_lists
                     (organization_id, name, universe, purpose, channels, created_by)
                   values (${org}, 'x', 'lead', 'commercial_reactivation', '{whatsapp}', ${actor})
                   returning id)
        insert into app.diagnosis_plans (organization_id, list_id, payload, created_by)
        select ${org}, id, '{}'::jsonb, ${actor} from l`,
  // Etapa 2.8. Snapshot de contexto: web e worker gravam (INSERT sob RLS da
  // org); a cadeia contato → snapshot nasce na mesma instrução, então a
  // recusa vem da RLS. Sem UPDATE/DELETE para papéis de execução.
  context_snapshots: (org) =>
    sql`with ct as (insert into app.contacts (organization_id, universe)
                    values (${org}, 'lead') returning id)
        insert into app.context_snapshots
          (organization_id, contact_id, engine_version, as_of, input_fingerprint,
           universe, stage, interruption, sufficiency_level, sufficiency_score,
           strategy, requires_human_review, package)
        select ${org}, id, 'context@1.1.0', '2026-12-12T12:00:00Z'::timestamptz,
               ${'a'.repeat(64)}, 'lead', 'new', 'never_contacted',
               'insufficient', 0, 'neutral', false,
               jsonb_build_object(
                 'engineVersion', 'context@1.1.0', 'contactId', id,
                 'universe', 'lead', 'asOf', '2026-12-12T12:00:00.000Z',
                 'inputFingerprint', ${'a'.repeat(64)}::text,
                 'timeline', '[]'::jsonb, 'timelineTotal', 0,
                 'facts', '[]'::jsonb, 'inferences', '[]'::jsonb,
                 'unknowns', '[]'::jsonb, 'conflicts', '[]'::jsonb,
                 'stage', 'new', 'interruption', 'never_contacted',
                 'sufficiency', jsonb_build_object(
                   'level', 'insufficient', 'score', 0, 'breakdown', '{}'::jsonb),
                 'strategy', 'neutral', 'strategyReason', 'no_history',
                 'requiresHumanReview', false,
                 'usableForMessage', jsonb_build_object(
                   'factIds', '[]'::jsonb, 'inferenceIds', '[]'::jsonb))
        from ct`,
};
const orgColumn = (table: string) => (table === 'organizations' ? 'id' : 'organization_id');

beforeAll(async () => {
  await migrator.connect();
  await createOrg(orgA, userA);
  await createOrg(orgB, userB);
  await withTenant(
    app,
    orgA,
    async (tx) => {
      await tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role, status) values
        (${orgA}, ${userC}, 'c@x.test', 'viewer', 'active'),
        (${orgA}, ${userS}, 's@x.test', 'operator', 'suspended')`);
    },
    { userId: userA },
  );
  // Popula B em todas as tabelas (exceto organizations, já criada).
  await withTenant(
    app,
    orgB,
    async (tx) => {
      for (const t of ['memberships', 'invitations', 'audit_log']) {
        await tx.execute(rowFor[t]!(orgB, userB));
      }
    },
    { userId: userB },
  );
  // Etapa 2: cada tabela populada pelo papel que pode gravá-la.
  const seedB = await seedCanonical(app, worker, orgB, userB);
  await seedPolicy(app, worker, seedB);
  // Etapa 2.7c-3, M1: uma intenção de B para o controle da matriz.
  await withTenant(
    app,
    orgB,
    async (tx) => {
      await tx.execute(
        insert('file_purge_intents', {
          organization_id: orgB,
          import_job_id: seedB.job,
          source: 'erasure',
          staging_rows_matched: 1,
          files_present: 1,
        }),
      );
    },
    { userId: userB },
  );
  // Etapa 2.7c-5: uma solicitação de B para o controle da matriz.
  // Pacote B: a policy exige contato existente na org — semeia com o contato
  // canônico de B (a tentativa cruzada A→B segue recusada pela policy).
  await withTenant(
    app,
    orgB,
    async (tx) =>
      tx.execute(sql`insert into app.erasure_requests
          (organization_id, contact_id, requested_by, reason_code, counts)
        values (${orgB}, ${seedB.contact}, ${userB}, 'titular_request', '{}'::jsonb)`),
    { userId: userB },
  );
  // Etapa 2.8: um snapshot de B para o controle da matriz. Quem semeia é o
  // worker (contato só ele insere); a tentativa a partir de A, como web,
  // é recusada por privilégio/RLS.
  await withTenant(worker, orgB, async (tx) =>
    tx.execute(rowFor['context_snapshots']!(orgB, userB)),
  );
  // Fase WhatsApp: abordagem e mensagem de B para o controle da matriz.
  // Canal whatsapp semeado pelo worker; lista/abordagem/mensagem pela web.
  const whatsappChannelB = await withTenant(worker, orgB, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
      values (${orgB}, ${seedB.contact}, 'whatsapp', '+5511999997777') returning id`);
    return rows[0]!.id;
  });
  await withTenant(
    app,
    orgB,
    async (tx) => {
      const { rows: lists } = await tx.execute<{ id: string }>(sql`
        insert into app.recovery_lists
          (organization_id, name, universe, purpose, channels, created_by)
        values (${orgB}, 'Lista WhatsApp B', 'lead', 'commercial_reactivation',
                '{whatsapp}', ${userB})
        returning id`);
      const { rows: approaches } = await tx.execute<{ id: string }>(sql`
        insert into app.whatsapp_approaches
          (organization_id, list_id, contact_id, contact_channel_id, channel, created_by)
        values (${orgB}, ${lists[0]!.id}, ${seedB.contact}, ${whatsappChannelB},
                'whatsapp', ${userB})
        returning id`);
      await tx.execute(sql`
        insert into app.whatsapp_messages
          (organization_id, approach_id, direction, cadence_step, body, status,
           idempotency_key, created_by)
        values (${orgB}, ${approaches[0]!.id}, 'outbound', 1, 'x', 'blocked',
                ${randomUUID()}, ${userB})`);
    },
    { userId: userB },
  );
  // Pacote C: um evento inbound de B para o controle da matriz.
  await withTenant(
    app,
    orgB,
    async (tx) => tx.execute(rowFor['whatsapp_inbound_events']!(orgB, userB)),
    {
      userId: userB,
    },
  );
  // Etapa 2.9: uma lista e um candidato de B para o controle da matriz.
  // Quem semeia é a web (dona das tabelas), sobre o contato canônico de B.
  await withTenant(
    app,
    orgB,
    async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`
        insert into app.recovery_lists
          (organization_id, name, universe, purpose, channels, created_by)
        values (${orgB}, 'Lista B', 'lead', 'commercial_reactivation', '{email}', ${userB})
        returning id`);
      await tx.execute(sql`
        insert into app.recovery_candidates
          (organization_id, list_id, contact_id, eligibility_result,
           eligibility_reason, evaluated_at)
        values (${orgB}, ${rows[0]!.id}, ${seedB.contact}, 'ineligible', 'no_channel', now())`);
    },
    { userId: userB },
  );
  // Diagnóstico + bot: um plano de B para o controle da matriz.
  await withTenant(app, orgB, async (tx) => tx.execute(rowFor['diagnosis_plans']!(orgB, userB)), {
    userId: userB,
  });
});

afterAll(async () => {
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

describe('matriz de isolamento entre organizações (todas as tabelas de app)', () => {
  it('toda tabela do schema app está coberta pela matriz', async () => {
    const { rows } = await migrator.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'app' and c.relkind in ('r','p') and c.relname not like '%probe%'
       order by 1`,
    );
    const missing = rows.map((r) => r.relname).filter((t) => !rowFor[t]);
    expect(missing, 'tabela nova sem caso na matriz de isolamento').toEqual([]);
  });

  for (const table of Object.keys(rowFor)) {
    describe(`app.${table}`, () => {
      const inA = (fn: (tx: Tx) => Promise<unknown>) =>
        withTenant(app, orgA, fn, { userId: userA });
      const col = sql.raw(orgColumn(table));
      const tbl = sql.raw(`app.${table}`);

      it('controle: B enxerga as próprias linhas', async () => {
        const r = await withTenant(
          app,
          orgB,
          (tx) => tx.execute(sql`select count(*)::int as n from ${tbl} where ${col} = ${orgB}`),
          { userId: userB },
        );
        expect((r.rows[0] as { n: number }).n).toBeGreaterThan(0);
      });

      it('A não lê linhas de B', async () => {
        const r = await inA((tx) =>
          tx.execute(sql`select count(*)::int as n from ${tbl} where ${col} = ${orgB}`),
        );
        expect(((r as { rows: { n: number }[] }).rows[0] as { n: number }).n).toBe(0);
      });

      it('A não grava linhas em B', async () => {
        const target = table === 'organizations' ? randomUUID() : orgB;
        await expectDbError(
          inA((tx) => tx.execute(rowFor[table]!(target, userA))),
          /row-level security|permission denied/,
        );
      });

      it('A não altera nem exclui linhas de B', async () => {
        for (const stmt of [
          sql`update ${tbl} set ${col} = ${col} where ${col} = ${orgB}`,
          sql`delete from ${tbl} where ${col} = ${orgB}`,
        ]) {
          const result = await inA((tx) => tx.execute(stmt)).then(
            (r) => ({ rowCount: (r as { rowCount: number }).rowCount }),
            (e: Error & { cause?: Error }) => ({ error: e.cause?.message ?? e.message }),
          );
          if ('error' in result) expect(result.error).toMatch(/permission denied/);
          else expect(result.rowCount).toBe(0);
        }
      });
    });
  }
});

describe('withMember', () => {
  it('membro ativo recebe o papel e o usuário fica no contexto da transação', async () => {
    const out = await withMember(app, { organizationId: orgA, userId: userA }, async (tx, m) => {
      const r = await tx.execute<{ u: string }>(sql`select app.current_user_id()::text as u`);
      return { role: m.role, u: r.rows[0]!.u };
    });
    expect(out).toEqual({ role: 'owner', u: userA });
  });

  it('não membro é recusado antes de executar a função', async () => {
    let ran = false;
    await expect(
      withMember(app, { organizationId: orgA, userId: userB }, async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(MembershipError);
    expect(ran).toBe(false);
  });

  it('membro suspenso é recusado', async () => {
    await expect(
      withMember(app, { organizationId: orgA, userId: userS }, async () => 1),
    ).rejects.toBeInstanceOf(MembershipError);
  });

  it('membro de A não acessa B mesmo informando o id de B', async () => {
    await expect(
      withMember(app, { organizationId: orgB, userId: userC }, async () => 1),
    ).rejects.toBeInstanceOf(MembershipError);
  });

  it('ids ausentes ou inválidos são rejeitados', async () => {
    for (const ids of [
      { organizationId: '', userId: userA },
      { organizationId: orgA, userId: 'abc' },
    ]) {
      await expect(withMember(app, ids, async () => 1)).rejects.toBeInstanceOf(TenantContextError);
    }
  });
});

describe('contexto só de usuário (withUser)', () => {
  it('lista apenas as próprias memberships e organizações', async () => {
    const out = await withUser(app, userC, async (tx) => {
      const m = await tx.execute<{ o: string }>(
        sql`select organization_id::text as o from app.memberships`,
      );
      const o = await tx.execute<{ id: string }>(sql`select id::text from app.organizations`);
      return { m: m.rows.map((r) => r.o), o: o.rows.map((r) => r.id) };
    });
    expect(out).toEqual({ m: [orgA], o: [orgA] });
  });

  it('tabelas sem leitura por usuário exigem organização', async () => {
    for (const t of ['invitations', 'audit_log']) {
      await expectDbError(
        withUser(app, userC, (tx) => tx.execute(sql`select * from ${sql.raw('app.' + t)}`)),
        /RETORNA_TENANT_CONTEXT_MISSING/,
      );
    }
  });

  it('sem nenhum contexto, memberships e organizations falham', async () => {
    for (const t of ['memberships', 'organizations']) {
      await expectDbError(
        app.execute(sql`select * from ${sql.raw('app.' + t)}`),
        /RETORNA_TENANT_CONTEXT_MISSING/,
      );
    }
  });
});

describe('criação de organização', () => {
  it('exige created_by igual ao usuário do contexto', async () => {
    const org = randomUUID();
    await expectDbError(
      withTenant(
        app,
        org,
        (tx) =>
          tx.execute(sql`insert into app.organizations (id, name, timezone, created_by)
                         values (${org}, 'x', 'UTC', ${userB})`),
        { userId: userA },
      ),
      /row-level security/,
    );
  });
});

describe('auditoria', () => {
  it('papéis de execução não alteram nem excluem registros', async () => {
    for (const db of [app, worker]) {
      for (const stmt of [
        sql`update app.audit_log set action = 'x'`,
        sql`delete from app.audit_log`,
      ]) {
        await expectDbError(
          withTenant(db, orgA, (tx) => tx.execute(stmt), { userId: userA }),
          /permission denied/,
        );
      }
    }
  });

  it('o ator não pode ser forjado', async () => {
    await expectDbError(
      withTenant(
        app,
        orgA,
        (tx) =>
          tx.execute(sql`insert into app.audit_log (organization_id, actor_type, actor_id, action)
                         values (${orgA}, 'user', ${userB}, 'forjado')`),
        { userId: userA },
      ),
      /row-level security/,
    );
    await expectDbError(
      withTenant(
        app,
        orgA,
        (tx) =>
          tx.execute(sql`insert into app.audit_log (organization_id, actor_type, action)
                         values (${orgA}, 'system', 'forjado')`),
        { userId: userA },
      ),
      /row-level security/,
    );
  });

  it('o worker não registra evento como usuário, mesmo com usuário no contexto', async () => {
    await expectDbError(
      withTenant(
        worker,
        orgA,
        (tx) =>
          tx.execute(sql`insert into app.audit_log (organization_id, actor_type, actor_id, action)
                         values (${orgA}, 'user', ${userA}, 'forjado.pelo.worker')`),
        { userId: userA },
      ),
      /row-level security/,
    );
  });

  it('o worker registra eventos de sistema', async () => {
    await withTenant(worker, orgA, (tx) =>
      tx.execute(sql`insert into app.audit_log (organization_id, actor_type, action)
                     values (${orgA}, 'system', 'test.system')`),
    );
  });

  it('o registro participa da transação: rollback não deixa auditoria', async () => {
    const action = `test.rollback.${randomUUID()}`;
    await expect(
      withTenant(
        app,
        orgA,
        async (tx) => {
          await tx.execute(sql`insert into app.audit_log (organization_id, actor_type, actor_id, action)
                               values (${orgA}, 'user', ${userA}, ${action})`);
          throw new Error('falha depois da auditoria');
        },
        { userId: userA },
      ),
    ).rejects.toThrow('falha depois da auditoria');
    const r = await withTenant(
      app,
      orgA,
      (tx) =>
        tx.execute(sql`select count(*)::int as n from app.audit_log where action = ${action}`),
      { userId: userA },
    );
    expect((r.rows[0] as { n: number }).n).toBe(0);
  });
});

describe('privilégios mínimos do worker', () => {
  it('não grava memberships nem convites; lê a organização do contexto', async () => {
    for (const stmt of [rowFor.memberships!(orgA, userA), rowFor.invitations!(orgA, userA)]) {
      await expectDbError(
        withTenant(worker, orgA, (tx) => tx.execute(stmt)),
        /permission denied/,
      );
    }
    const r = await withTenant(worker, orgA, (tx) =>
      tx.execute<{ id: string }>(sql`select id::text from app.organizations`),
    );
    expect(r.rows.map((x) => x.id)).toEqual([orgA]);
  });
});

describe('API pública do Supabase (só quando os papéis existem)', () => {
  it('anon e authenticated não têm privilégios em app, ops e pgboss', async () => {
    const { rows: roles } = await migrator.query<{ rolname: string }>(
      `select rolname from pg_roles where rolname in ('anon', 'authenticated')`,
    );
    for (const { rolname } of roles) {
      const { rows } = await migrator.query(
        `select n.nspname from pg_namespace n
         where n.nspname in ('app','ops','pgboss') and has_schema_privilege($1, n.oid, 'USAGE')`,
        [rolname],
      );
      expect(rows, `${rolname} com USAGE em schema interno`).toEqual([]);
    }
  });
});

describe('withMember sob concorrência (FOR SHARE OF m, o)', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function newOrgWithOperator() {
    const org = randomUUID();
    const owner = randomUUID();
    const member = randomUUID();
    await createOrg(org, owner);
    await withTenant(
      app,
      org,
      (tx) =>
        tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role)
                       values (${org}, ${member}, ${member + '@x.test'}, 'operator')`),
      { userId: owner },
    );
    return { org, member };
  }

  it.each([
    [
      'suspensão da membership',
      `update app.memberships set status = 'suspended' where organization_id = $1 and user_id = $2`,
    ],
    [
      'remoção da membership',
      `delete from app.memberships where organization_id = $1 and user_id = $2`,
    ],
    [
      'suspensão da organização',
      `update app.organizations set status = 'suspended' where id = $1 and $2::uuid is not null`,
    ],
  ])('%s aguarda a operação em andamento; operações seguintes são recusadas', async (_, change) => {
    const { org, member } = await newOrgWithOperator();
    const other = new pg.Client({ connectionString: urls.app });
    await other.connect();
    const order: string[] = [];
    let pending: Promise<unknown> = Promise.resolve();
    try {
      await withMember(app, { organizationId: org, userId: member }, async (tx) => {
        order.push('membership verificada');
        await other.query('begin');
        await other.query(`select set_config('app.organization_id', $1, true)`, [org]);
        pending = other
          .query(change, [org, member])
          .then(() => other.query('commit'))
          .then(() => order.push('alteração confirmada'));
        const blocked = await Promise.race([
          pending.then(() => false),
          sleep(500).then(() => true),
        ]);
        order.push(blocked ? 'alteração aguardando' : 'alteração NÃO aguardou');
        await tx.execute(sql`insert into app.audit_log (organization_id, actor_type, actor_id, action)
                             values (${org}, 'user', ${member}, 'operacao.concorrente')`);
        order.push('operação gravada');
      });
      await pending;
      expect(order).toEqual([
        'membership verificada',
        'alteração aguardando',
        'operação gravada',
        'alteração confirmada',
      ]);
      await expect(
        withMember(app, { organizationId: org, userId: member }, async () => 1),
      ).rejects.toBeInstanceOf(MembershipError);
    } finally {
      await other.end();
    }
  });
});
