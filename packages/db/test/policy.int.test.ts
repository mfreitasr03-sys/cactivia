import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { withTenant, type Tx } from '../src/tenant';
import {
  attestationInsert,
  insert,
  nextInt,
  randomSha,
  seedCanonical,
  seedPolicy,
  type CanonicalSeed,
  type PolicySeed,
} from './canonical-seed';
import { expectDbError } from './db-error';
import { urls } from './env';

/**
 * Etapa 2, PR 2.3: esquema de política (docs/development/etapa-2.md §10).
 * O banco valida estrutura; a autenticidade do revisor é da aplicação (I6) e não é
 * testada nem afirmada aqui.
 */

const app = createDatabase(urls.app, 'test-policy-app');
const worker = createDatabase(urls.worker, 'test-policy-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });

const TABLES = ['permission_attestations', 'communication_permissions', 'suppression_entries'];

let A: CanonicalSeed;
let B: CanonicalSeed;
let PA: PolicySeed;
let PB: PolicySeed;
const users = {
  admin: randomUUID(),
  operator: randomUUID(),
  sales: randomUUID(),
  viewer: randomUUID(),
  suspended: randomUUID(),
};

async function createOrg(org: string, user: string) {
  await withTenant(
    app,
    org,
    async (tx) => {
      await tx.execute(sql`insert into app.organizations (id, name, timezone, created_by)
                           values (${org}, 'Org', 'America/Sao_Paulo', ${user})`);
      await tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role)
                           values (${org}, ${user}, ${user + '@x.test'}, 'owner')`);
    },
    { userId: user },
  );
}

const asApp = <T>(org: string, user: string, fn: (tx: Tx) => Promise<T>) =>
  withTenant(app, org, fn, { userId: user });
const asWorker = <T>(org: string, fn: (tx: Tx) => Promise<T>) => withTenant(worker, org, fn);
const rows = async <T>(p: Promise<unknown>) => ((await p) as { rows: T[] }).rows;
const one = async (org: string, q: SQL) =>
  (await rows<{ id: string }>(asWorker(org, (tx) => tx.execute(q))))[0]!.id;

async function ownerDelete(org: string, table: string, id: string) {
  await migrator.query('begin');
  try {
    await migrator.query(`select set_config('app.organization_id', $1, true)`, [org]);
    const r = await migrator.query(`delete from app.${table} where id = $1`, [id]);
    expect(r.rowCount).toBe(1);
    await migrator.query('commit');
  } catch (e) {
    await migrator.query('rollback');
    throw e;
  }
}

/** Destino novo em A (cadeia de permissões sem raiz). */
async function newChannel(channel: 'email' | 'whatsapp' | 'phone' = 'email') {
  const value =
    channel === 'email'
      ? `n-${randomUUID()}@exemplo.test`
      : `+55119${String(nextInt()).padStart(8, '0').slice(-8)}`;
  return one(
    A.org,
    insert('contact_channels', {
      organization_id: A.org,
      contact_id: A.contact,
      channel,
      value_normalized: value,
    }),
  );
}

type Cols = Record<string, string | number | boolean | null | Buffer>;
const perm = (o: Cols) =>
  insert('communication_permissions', {
    organization_id: A.org,
    channel: 'email',
    purpose: 'commercial_reactivation',
    legal_basis: 'consent',
    status: 'granted',
    source: 'web_form',
    evidence: '{"form":"f-1"}',
    captured_at: '2026-01-01T00:00:00Z',
    ...o,
  });
const REVIEW = {
  reviewed_by: randomUUID(),
  reviewed_at: '2026-01-02T00:00:00Z',
  review_justification: 'Revisão do pedido do titular',
};
const supp = (o: Cols) =>
  insert('suppression_entries', {
    organization_id: A.org,
    channel: 'email',
    purpose: 'commercial_reactivation',
    value_kind: 'email',
    value_hmac: randomBytes(32),
    key_version: 'v1',
    reason: 'opt_out',
    source: 'teste',
    ...o,
  });

beforeAll(async () => {
  await migrator.connect();
  const [orgA, orgB, userA, userB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await createOrg(orgA, userA);
  await createOrg(orgB, userB);
  await asApp(orgA, userA, (tx) =>
    tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role, status) values
      (${orgA}, ${users.admin}, 'admin@x.test', 'admin', 'active'),
      (${orgA}, ${users.operator}, 'op@x.test', 'operator', 'active'),
      (${orgA}, ${users.sales}, 'sales@x.test', 'sales', 'active'),
      (${orgA}, ${users.viewer}, 'viewer@x.test', 'viewer', 'active'),
      (${orgA}, ${users.suspended}, 'susp@x.test', 'admin', 'suspended')`),
  );
  A = await seedCanonical(app, worker, orgA, userA);
  B = await seedCanonical(app, worker, orgB, userB);
  PA = await seedPolicy(app, worker, A);
  PB = await seedPolicy(app, worker, B);
});

afterAll(async () => {
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

describe('isolamento e FKs compostas entre organizações', () => {
  it('worker de A não lê nada de B nas três tabelas', async () => {
    for (const t of TABLES) {
      const r = await rows<{ n: number }>(
        asWorker(A.org, (tx) =>
          tx.execute(sql`select count(*)::int as n from ${sql.raw('app.' + t)}
                         where organization_id = ${B.org}`),
        ),
      );
      expect(r[0]!.n, t).toBe(0);
    }
  });

  it.each([
    ['destino de B', { contact_channel_id: 'B.channel' }, 'communication_permissions_channel_fk'],
    [
      'atestado de B',
      { attestation_id: 'B.attestation' },
      'communication_permissions_attestation_fk',
    ],
    ['job de B', { import_job_id: 'B.job' }, 'communication_permissions_job_fk'],
    ['linha de B', { import_row_id: 'B.row' }, 'communication_permissions_row_fk'],
  ])('permissão apontando para %s é recusada', async (_n, o, fk) => {
    const ch = await newChannel();
    const map: Record<string, string> = {
      'B.channel': B.channel,
      'B.attestation': PB.attestation,
      'B.job': B.job,
      'B.row': B.row,
    };
    const over = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, map[v]!]));
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(perm({ contact_channel_id: ch, ...over }))),
      new RegExp(fk),
    );
  });

  it('substituição apontando para registro de B é recusada (permissão e supressão)', async () => {
    await expectDbError(
      asWorker(A.org, (tx) =>
        tx.execute(
          perm({
            contact_channel_id: A.channel,
            status: 'revoked',
            revocation_source: 'x',
            evidence: '{}',
            supersedes_id: PB.permission,
          }),
        ),
      ),
      /communication_permissions_supersedes_fk/,
    );
    await expectDbError(
      asWorker(A.org, (tx) =>
        tx.execute(
          supp({
            value_hmac: PB.hmac,
            supersedes_id: PB.suppression,
            supersedes_pending_review: false,
            ...REVIEW,
          }),
        ),
      ),
      /suppression_entries_supersedes_fk/,
    );
  });

  it('atestado apontando para job de B é recusado', async () => {
    await expectDbError(
      asApp(A.org, A.user, (tx) => tx.execute(attestationInsert(A, PB.shaJob, PB.sha))),
      /permission_attestations_job_sha_fk/,
    );
  });
});

describe('atestado (D6): validação no banco', () => {
  const ok = (user: string, role: string, o = {}) =>
    asApp(A.org, user, (tx) =>
      tx.execute(
        attestationInsert(A, PA.shaJob, PA.sha, { attested_by: user, attester_role: role, ...o }),
      ),
    );

  it('aceita owner e admin com reautenticação recente', async () => {
    await ok(A.user, 'owner');
    await ok(users.admin, 'admin');
  });

  it.each([
    [
      'usuário diferente do autenticado',
      () =>
        asApp(A.org, A.user, (tx) =>
          tx.execute(
            attestationInsert(A, PA.shaJob, PA.sha, {
              attested_by: users.admin,
              attester_role: 'admin',
            }),
          ),
        ),
    ],
    ['membership suspenso', () => ok(users.suspended, 'admin')],
    ['sem membership', () => ok(randomUUID(), 'admin')],
    ['operator', () => ok(users.operator, 'admin')],
    ['sales', () => ok(users.sales, 'admin')],
    ['viewer', () => ok(users.viewer, 'admin')],
    ['papel registrado diferente do efetivo', () => ok(A.user, 'admin')],
    ['attested_at forjado', () => ok(A.user, 'owner', { attested_at: '2026-01-01T00:00:00Z' })],
  ])('recusa: %s', async (_n, run) => {
    await expectDbError(run(), /row-level security/);
  });

  it.each([
    ['reautenticação há 11 minutos', sql`now() - interval '11 minutes'`],
    ['reautenticação no futuro', sql`now() + interval '1 minute'`],
  ])('recusa: %s', async (_n, when) => {
    await expectDbError(
      ok(A.user, 'owner', { reauthenticated_at: when }),
      /row-level security|permission_attestations_reauth_window/,
    );
  });

  it('aceita reautenticação no limite de 10 minutos', async () => {
    await ok(A.user, 'owner', { reauthenticated_at: sql`now() - interval '9 minutes 59 seconds'` });
  });

  it('o worker não grava atestado', async () => {
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(attestationInsert(A, PA.shaJob, PA.sha))),
      /permission denied/,
    );
  });

  it.each([
    ['hash divergente do job', { file_sha256: 'HASH' }, /permission_attestations_job_sha_fk/],
    ['hash nulo', { file_sha256: null }, /null value in column "file_sha256"/],
    ['evidência vazia', { evidence_refs: '[]' }, /permission_attestations_evidence/],
    ['canais vazios', { channels: '{}' }, /permission_attestations_channels/],
    ['canal desconhecido', { channels: '{sms}' }, /permission_attestations_channels/],
    ['escopo inválido', { row_scope: '{"type":"filter"}' }, /permission_attestations_row_scope/],
    [
      'escopo sem tipo (NULL não pode aceitar)',
      { row_scope: '{"from":1,"to":2}' },
      /permission_attestations_row_scope/,
    ],
    [
      'intervalo invertido',
      { row_scope: '{"type":"rows","from":9,"to":2}' },
      /permission_attestations_row_scope/,
    ],
    ['finalidade fora da lista', { purpose: 'marketing' }, /permission_attestations_purpose/],
  ] as const)('recusa: %s', async (_n, o, re) => {
    const over = Object.fromEntries(
      Object.entries(o).map(([k, v]) => [k, v === 'HASH' ? randomSha() : v]),
    );
    await expectDbError(ok(A.user, 'owner', over), re);
  });

  it('aceita escopo por intervalo de linhas', async () => {
    await ok(A.user, 'owner', { row_scope: '{"type":"rows","from":1,"to":500}' });
  });
});

describe('permissões', () => {
  it('canal da permissão diferente do canal do destino é recusado', async () => {
    const ch = await newChannel('email');
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(perm({ contact_channel_id: ch, channel: 'whatsapp' }))),
      /communication_permissions_channel_fk/,
    );
  });

  it.each([
    ['concessão sem evidência', { evidence: '{}' }, 'communication_permissions_granted'],
    ['concessão sem base legal', { legal_basis: null }, 'communication_permissions_granted'],
    ['concessão sem captured_at', { captured_at: null }, 'communication_permissions_granted'],
    [
      'captura no futuro',
      { captured_at: '2999-01-01T00:00:00Z' },
      'communication_permissions_granted',
    ],
    [
      'revogação sem origem',
      { status: 'revoked', evidence: '{}' },
      'communication_permissions_revoked',
    ],
    ['finalidade fora da lista', { purpose: 'marketing' }, 'communication_permissions_purpose'],
  ] as const)('recusa: %s', async (_n, o, c) => {
    const ch = await newChannel();
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(perm({ contact_channel_id: ch, ...o }))),
      new RegExp(`check constraint "${c}"`),
    );
  });

  it('recorded_at forjado é recusado', async () => {
    const ch = await newChannel();
    await expectDbError(
      asWorker(A.org, (tx) =>
        tx.execute(perm({ contact_channel_id: ch, recorded_at: '2026-06-01T00:00:00Z' })),
      ),
      /row-level security/,
    );
  });

  describe('whatsapp_inbound', () => {
    const wa = (ch: string, o: Cols) =>
      perm({ contact_channel_id: ch, channel: 'whatsapp', source: 'whatsapp_inbound', ...o });

    it.each([
      ['mensagem genérica', { evidence: '{"provider_message_id":"wamid.1"}' }],
      [
        'autorização de outra finalidade',
        {
          evidence:
            '{"kind":"explicit_opt_in","provider_message_id":"wamid.2","purpose":"service_followup"}',
        },
      ],
      [
        'autorização sem id da mensagem',
        { evidence: '{"kind":"explicit_opt_in","purpose":"commercial_reactivation"}' },
      ],
    ])('concessão recusada: %s', async (_n, o) => {
      const ch = await newChannel('whatsapp');
      await expectDbError(
        asWorker(A.org, (tx) => tx.execute(wa(ch, o))),
        /communication_permissions_whatsapp_inbound/,
      );
    });

    it('concessão com autorização explícita da mesma finalidade é aceita; revogação também', async () => {
      const ch = await newChannel('whatsapp');
      const g = await one(
        A.org,
        wa(ch, {
          evidence:
            '{"kind":"explicit_opt_in","provider_message_id":"wamid.3","purpose":"commercial_reactivation"}',
        }),
      );
      await one(
        A.org,
        wa(ch, {
          status: 'revoked',
          evidence: '{}',
          revocation_source: 'opt_out',
          supersedes_id: g,
        }),
      );
    });
  });

  describe('cadeia por destino e finalidade (refinamento A)', () => {
    it('histórico preservado e estado vigente único e determinístico', async () => {
      const ch = await newChannel();
      const r1 = await one(A.org, perm({ contact_channel_id: ch }));
      const r2 = await one(
        A.org,
        perm({
          contact_channel_id: ch,
          status: 'revoked',
          evidence: '{}',
          revocation_source: 'titular',
          supersedes_id: r1,
        }),
      );
      const r3 = await one(
        A.org,
        perm({
          contact_channel_id: ch,
          captured_at: '2026-03-01T00:00:00Z',
          evidence: '{"form":"f-2"}',
          supersedes_id: r2,
        }),
      );
      const chain = await rows<{ id: string; seq: number }>(
        asWorker(A.org, (tx) =>
          tx.execute(sql`select id, seq from app.communication_permissions
                         where contact_channel_id = ${ch} and purpose = 'commercial_reactivation'
                         order by seq`),
        ),
      );
      expect(chain.map((c) => c.id)).toEqual([r1, r2, r3]);
      const current = await rows<{ id: string }>(
        asWorker(A.org, (tx) =>
          tx.execute(sql`select p.id from app.communication_permissions p
                         where p.contact_channel_id = ${ch} and p.purpose = 'commercial_reactivation'
                           and not exists (select 1 from app.communication_permissions s
                                           where s.supersedes_id = p.id)`),
        ),
      );
      expect(current).toEqual([{ id: r3 }]);
    });

    it('segunda raiz, segundo sucessor e autorreferência são recusados', async () => {
      const ch = await newChannel();
      const r1 = await one(A.org, perm({ contact_channel_id: ch }));
      await expectDbError(
        asWorker(A.org, (tx) => tx.execute(perm({ contact_channel_id: ch }))),
        /communication_permissions_one_root/,
      );
      const rev = { status: 'revoked', evidence: '{}', revocation_source: 'x', supersedes_id: r1 };
      await one(A.org, perm({ contact_channel_id: ch, ...rev }));
      await expectDbError(
        asWorker(A.org, (tx) => tx.execute(perm({ contact_channel_id: ch, ...rev }))),
        /communication_permissions_one_successor/,
      );
      const self = randomUUID();
      await expectDbError(
        asWorker(A.org, (tx) =>
          tx.execute(perm({ id: self, contact_channel_id: ch, ...rev, supersedes_id: self })),
        ),
        /communication_permissions_no_self/,
      );
    });

    it('substituto com outro destino ou outra finalidade é recusado', async () => {
      const ch = await newChannel();
      const other = await newChannel();
      const r1 = await one(A.org, perm({ contact_channel_id: ch }));
      for (const o of [
        { contact_channel_id: other },
        { contact_channel_id: ch, purpose: 'service_followup' },
      ] as Cols[]) {
        await expectDbError(
          asWorker(A.org, (tx) => tx.execute(perm({ ...o, supersedes_id: r1 }))),
          /communication_permissions_supersedes_fk/,
        );
      }
    });
  });
});

describe('supressões (refinamento C)', () => {
  const block = (o: Cols = {}) => one(A.org, supp(o));
  const identity = (h: Buffer, o: Cols = {}) => ({ value_hmac: h, ...o });

  it('substituto com outra identidade (tipo, HMAC, versão) é recusado', async () => {
    const h = randomBytes(32);
    const b1 = await block(identity(h));
    for (const o of [
      { value_hmac: randomBytes(32) },
      { value_kind: 'phone', channel: 'phone' },
      { key_version: 'v2' },
    ] as Cols[]) {
      await expectDbError(
        asWorker(A.org, (tx) =>
          tx.execute(
            supp({
              ...identity(h),
              ...o,
              supersedes_id: b1,
              supersedes_pending_review: false,
              ...REVIEW,
            }),
          ),
        ),
        /suppression_entries_supersedes_fk/,
      );
    }
  });

  it.each([
    ['block sobre block pendente', 'block', true],
    ['block sobre block não pendente', 'block', false],
    ['release sobre block pendente', 'release', true],
    ['release sobre block não pendente', 'release', false],
  ] as const)('revisão obrigatória — %s', async (_n, effect, pending) => {
    const h = randomBytes(32);
    const b1 = await block(identity(h, { pending_review: pending }));
    const sub = { ...identity(h), effect, supersedes_id: b1, supersedes_pending_review: pending };
    for (const missing of ['reviewed_by', 'reviewed_at', 'review_justification'] as const) {
      await expectDbError(
        asWorker(A.org, (tx) => tx.execute(supp({ ...sub, ...REVIEW, [missing]: null }))),
        /check constraint "suppression_entries_review_required"/,
      );
    }
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp({ ...sub, ...REVIEW, review_justification: '  ' }))),
      /check constraint "suppression_entries_review_required"/,
    );
    await block({ ...sub, ...REVIEW });
  });

  it('cópia da condição de revisão divergente do original é recusada; ausente também', async () => {
    const h = randomBytes(32);
    const b1 = await block(identity(h, { pending_review: true }));
    await expectDbError(
      asWorker(A.org, (tx) =>
        tx.execute(
          supp({ ...identity(h), supersedes_id: b1, supersedes_pending_review: false, ...REVIEW }),
        ),
      ),
      /suppression_entries_supersedes_fk/,
    );
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp({ ...identity(h), supersedes_id: b1, ...REVIEW }))),
      /suppression_entries_supersedes_review_flag/,
    );
  });

  it('segundo sucessor e autorreferência são recusados', async () => {
    const h = randomBytes(32);
    const b1 = await block(identity(h));
    const sub = { ...identity(h), supersedes_id: b1, supersedes_pending_review: false, ...REVIEW };
    await block(sub);
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp(sub))),
      /suppression_entries_one_successor/,
    );
    const self = randomUUID();
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp({ ...sub, id: self, supersedes_id: self }))),
      /suppression_entries_no_self/,
    );
  });

  it.each([
    [
      'alcance all sem justificativa',
      { channel: 'all' },
      'suppression_entries_scope_justification',
    ],
    [
      'finalidade all sem justificativa',
      { purpose: 'all' },
      'suppression_entries_scope_justification',
    ],
    ['HMAC com 31 bytes', { value_hmac: randomBytes(31) }, 'suppression_entries_hmac_len'],
    ['versão de chave inválida', { key_version: 'k1' }, 'suppression_entries_key_version'],
    ['canal incoerente com o tipo', { channel: 'whatsapp' }, 'suppression_entries_kind_channel'],
    ['motivo fora da lista', { reason: 'spam' }, 'suppression_entries_reason'],
  ] as const)('recusa: %s', async (_n, o, c) => {
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp(o))),
      new RegExp(`check constraint "${c}"`),
    );
  });

  it('created_at forjado é recusado', async () => {
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp({ created_at: '2026-01-01T00:00:00Z' }))),
      /row-level security/,
    );
  });

  it('alcance all com justificativa é aceito', async () => {
    await block({
      channel: 'all',
      purpose: 'all',
      scope_justification: 'Pedido para cessar todo contato',
    });
  });
});

describe('release (refinamento B): igualdade exata de alcance', () => {
  const phoneBlock = (o: Cols = {}) =>
    one(A.org, supp({ value_kind: 'phone', channel: 'whatsapp', ...o }));

  it('sem supersedes_id é recusado', async () => {
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp({ effect: 'release' }))),
      /suppression_entries_release_requires_target/,
    );
  });

  it('alcance idêntico ao block é aceito', async () => {
    const h = randomBytes(32);
    const b = await phoneBlock({ value_hmac: h });
    await one(
      A.org,
      supp({
        value_kind: 'phone',
        channel: 'whatsapp',
        value_hmac: h,
        effect: 'release',
        supersedes_id: b,
        supersedes_pending_review: false,
        ...REVIEW,
      }),
    );
  });

  it.each([
    ['canal diferente', { channel: 'whatsapp' }, { channel: 'phone' }],
    [
      'finalidade diferente',
      { channel: 'whatsapp' },
      { channel: 'whatsapp', purpose: 'service_followup' },
    ],
    [
      'release específico sobre block all',
      { channel: 'all', purpose: 'all', scope_justification: 'x' },
      { channel: 'whatsapp', purpose: 'commercial_reactivation' },
    ],
    [
      'release all sobre block específico',
      { channel: 'whatsapp' },
      { channel: 'all', purpose: 'all', scope_justification: 'x' },
    ],
  ] as const)(
    'alcance divergente é recusado (sem release parcial): %s',
    async (_n, target, rel) => {
      const h = randomBytes(32);
      const b = await one(A.org, supp({ value_kind: 'phone', value_hmac: h, ...target }));
      await expectDbError(
        asWorker(A.org, (tx) =>
          tx.execute(
            supp({
              value_kind: 'phone',
              value_hmac: h,
              ...rel,
              effect: 'release',
              supersedes_id: b,
              supersedes_pending_review: false,
              ...REVIEW,
            }),
          ),
        ),
        /suppression_entries_release_scope_fk/,
      );
    },
  );

  it('alvo que é release é recusado', async () => {
    const h = randomBytes(32);
    const b = await phoneBlock({ value_hmac: h });
    const base = {
      value_kind: 'phone',
      channel: 'whatsapp',
      value_hmac: h,
      effect: 'release',
      supersedes_pending_review: false,
      ...REVIEW,
    };
    const r = await one(A.org, supp({ ...base, supersedes_id: b }));
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(supp({ ...base, supersedes_id: r }))),
      /suppression_entries_release_scope_fk/,
    );
  });

  it('mudança de alcance por novo block revisado é aceita; release dele exige o alcance novo', async () => {
    const h = randomBytes(32);
    const wide = await one(
      A.org,
      supp({
        value_kind: 'phone',
        value_hmac: h,
        channel: 'all',
        purpose: 'all',
        scope_justification: 'x',
      }),
    );
    const narrow = await one(
      A.org,
      supp({
        value_kind: 'phone',
        value_hmac: h,
        channel: 'whatsapp',
        supersedes_id: wide,
        supersedes_pending_review: false,
        ...REVIEW,
      }),
    );
    await one(
      A.org,
      supp({
        value_kind: 'phone',
        value_hmac: h,
        channel: 'whatsapp',
        effect: 'release',
        supersedes_id: narrow,
        supersedes_pending_review: false,
        ...REVIEW,
      }),
    );
  });

  it('PostgreSQL: colunas geradas armazenadas compõem a FK de alcance do release', async () => {
    const { rows: cols } = await migrator.query<{ attname: string; attgenerated: string }>(
      `select attname, attgenerated from pg_attribute
       where attrelid = 'app.suppression_entries'::regclass
         and attname in ('release_target_id', 'release_target_effect') order by attname`,
    );
    expect(cols).toEqual([
      { attname: 'release_target_effect', attgenerated: 's' },
      { attname: 'release_target_id', attgenerated: 's' },
    ]);
    const { rows: fk } = await migrator.query<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint
       where conname = 'suppression_entries_release_scope_fk'`,
    );
    expect(fk[0]!.def).toBe(
      'FOREIGN KEY (organization_id, release_target_id, channel, purpose, release_target_effect) ' +
        'REFERENCES app.suppression_entries(organization_id, id, channel, purpose, effect)',
    );
    // As colunas geradas só valem em release: num block ficam nulas e a FK não se aplica.
    const h = randomBytes(32);
    const b = await one(A.org, supp({ value_hmac: h }));
    const v = await rows<{
      release_target_id: string | null;
      release_target_effect: string | null;
    }>(
      asWorker(A.org, (tx) =>
        tx.execute(sql`select release_target_id, release_target_effect
                       from app.suppression_entries where id = ${b}`),
      ),
    );
    expect(v[0]).toEqual({ release_target_id: null, release_target_effect: null });
    const r = await one(
      A.org,
      supp({
        value_hmac: h,
        effect: 'release',
        supersedes_id: b,
        supersedes_pending_review: false,
        ...REVIEW,
      }),
    );
    const w = await rows<{ release_target_id: string; release_target_effect: string }>(
      asWorker(A.org, (tx) =>
        tx.execute(sql`select release_target_id, release_target_effect
                       from app.suppression_entries where id = ${r}`),
      ),
    );
    expect(w[0]).toEqual({ release_target_id: b, release_target_effect: 'block' });
  });
});

describe('imutabilidade e privilégios', () => {
  it.each(TABLES)('%s: UPDATE e DELETE recusados para web e worker', async (t) => {
    const id = {
      permission_attestations: PA.attestation,
      communication_permissions: PA.permission,
      suppression_entries: PA.suppression,
    }[t]!;
    for (const run of [
      (q: SQL) => asApp(A.org, A.user, (tx) => tx.execute(q)),
      (q: SQL) => asWorker(A.org, (tx) => tx.execute(q)),
    ]) {
      await expectDbError(
        run(
          sql`update ${sql.raw('app.' + t)} set organization_id = organization_id where id = ${id}`,
        ),
        /permission denied/,
      );
      await expectDbError(
        run(sql`delete from ${sql.raw('app.' + t)} where id = ${id}`),
        /permission denied/,
      );
    }
  });

  it('políticas: SELECT/INSERT (+ DELETE estreito do migrator em permissões, 2.7c-5)', async () => {
    const { rows: r } = await migrator.query<{
      tablename: string;
      cmd: string;
      roles: string;
    }>(
      `select tablename, cmd, roles from pg_policies where schemaname = 'app' and tablename = any($1)
       order by 1, 2`,
      [TABLES],
    );
    for (const t of TABLES) {
      // Tipos de comando, sem duplicar: suppression_entries tem DUAS políticas
      // de INSERT desde a 0013 (uma por papel), o que é o desenho aprovado.
      // communication_permissions ganhou na 0025 a policy de DELETE da fase
      // records da exclusão assíncrona, só TO retorna_migrator.
      const expected =
        t === 'communication_permissions' ? ['DELETE', 'INSERT', 'SELECT'] : ['INSERT', 'SELECT'];
      expect([...new Set(r.filter((p) => p.tablename === t).map((p) => p.cmd))].sort(), t).toEqual(
        expected,
      );
      for (const p of r.filter((x) => x.tablename === t && x.cmd === 'DELETE')) {
        expect(p.roles).toEqual('{retorna_migrator}');
      }
    }
  });

  it.each([
    ['retorna_app', ['permission_attestations', 'suppression_entries']],
    ['retorna_worker', ['communication_permissions', 'suppression_entries']],
  ] as const)('%s: matriz exata', async (role, inserts) => {
    for (const t of TABLES) {
      const { rows: r } = await migrator.query<Record<string, boolean>>(
        `select has_table_privilege($1, $2, 'SELECT') as sel,
                has_table_privilege($1, $2, 'INSERT') as ins,
                has_any_column_privilege($1, $2, 'UPDATE') as upd,
                has_table_privilege($1, $2, 'DELETE') as del,
                has_table_privilege($1, $2, 'TRUNCATE') as trunc`,
        [role, `app.${t}`],
      );
      expect(r[0], `${role} ${t}`).toEqual({
        sel: true,
        ins: (inserts as readonly string[]).includes(t),
        upd: false,
        del: false,
        trunc: false,
      });
    }
  });
});

describe('expurgo, cascata e FK manual', () => {
  it('expurgo do staging preserva a origem permanente da permissão', async () => {
    const ch = await newChannel();
    const rowNumber = nextInt();
    const row = await one(
      A.org,
      insert('import_rows', {
        organization_id: A.org,
        import_job_id: A.job,
        row_number: rowNumber,
        raw: '{}',
      }),
    );
    const p = await one(
      A.org,
      perm({
        contact_channel_id: ch,
        import_job_id: A.job,
        source_row_number: rowNumber,
        import_row_id: row,
      }),
    );
    await ownerDelete(A.org, 'import_rows', row);
    const r = await rows<Record<string, unknown>>(
      asWorker(A.org, (tx) =>
        tx.execute(sql`select import_row_id, import_job_id, source_row_number
                       from app.communication_permissions where id = ${p}`),
      ),
    );
    expect(r[0]).toEqual({
      import_row_id: null,
      import_job_id: A.job,
      source_row_number: rowNumber,
    });
  });

  it('exclusão do destino remove a cadeia de permissões; a supressão permanece', async () => {
    const ch = await newChannel();
    const r1 = await one(A.org, perm({ contact_channel_id: ch }));
    await one(
      A.org,
      perm({
        contact_channel_id: ch,
        status: 'revoked',
        evidence: '{}',
        revocation_source: 'x',
        supersedes_id: r1,
      }),
    );
    const s = await one(A.org, supp({ reason: 'erasure' }));
    await ownerDelete(A.org, 'contact_channels', ch);
    const left = await rows<{ n: number }>(
      asWorker(A.org, (tx) =>
        tx.execute(
          sql`select count(*)::int as n from app.communication_permissions where contact_channel_id = ${ch}`,
        ),
      ),
    );
    expect(left[0]!.n).toBe(0);
    const kept = await rows<{ n: number }>(
      asWorker(A.org, (tx) =>
        tx.execute(sql`select count(*)::int as n from app.suppression_entries where id = ${s}`),
      ),
    );
    expect(kept[0]!.n).toBe(1);
  });

  it('FK manual da 0009 no catálogo', async () => {
    const { rows: r } = await migrator.query<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint
       where conname = 'communication_permissions_row_fk'`,
    );
    expect(r[0]!.def).toBe(
      'FOREIGN KEY (organization_id, import_row_id) REFERENCES app.import_rows(organization_id, id) ON DELETE SET NULL (import_row_id)',
    );
  });
});
