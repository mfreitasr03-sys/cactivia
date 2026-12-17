import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, type NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestEnv } from './setup-env';

/**
 * Etapa 2, PR 2.5b: rotas de importação (criar, partes, finalizar, declarar,
 * status, cancelar) com Supabase simulado e banco real — mesmo padrão de
 * api.int.test.ts.
 */
interface FakeSession {
  id: string;
  email: string;
  confirmed: boolean;
  aal: 'aal1' | 'aal2';
  revoked?: boolean;
}
const sessions = new Map<string, FakeSession>();
vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _u: string,
    _k: string,
    opts: { cookies: { getAll: () => { name: string; value: string }[] } },
  ) => {
    const current = () =>
      sessions.get(opts.cookies.getAll().find((c) => c.name === 'sb-test-auth-token')?.value ?? '');
    return {
      auth: {
        getClaims: async () => {
          const s = current();
          return s
            ? { data: { claims: { sub: s.id, email: s.email, aal: s.aal } }, error: null }
            : { data: null, error: new Error('invalid JWT') };
        },
        mfa: {
          getAuthenticatorAssuranceLevel: async () => {
            const s = current();
            return {
              data: { currentLevel: s?.aal ?? 'aal1', nextLevel: s?.aal ?? 'aal1' },
              error: null,
            };
          },
        },
        getUser: async () => {
          const s = current();
          if (!s || s.revoked)
            return { data: { user: null }, error: new Error('session_not_found') };
          return {
            data: {
              user: { id: s.id, email: s.email, email_confirmed_at: s.confirmed ? 'x' : null },
            },
            error: null,
          };
        },
      },
    };
  },
}));

const ORIGIN = 'http://127.0.0.1:3000';
const allowed = `${randomUUID()}@x.test`;
beforeEach(() => useTestEnv({ ORG_CREATION_ALLOWED_EMAILS: allowed }));
afterAll(async () => {
  const { stopImportPublisher } = await import('../lib/queue');
  await stopImportPublisher();
  const { getDb } = await import('../lib/db');
  await getDb().$client.end();
});

function login(over: Partial<FakeSession> = {}) {
  const s: FakeSession = {
    id: randomUUID(),
    email: `${randomUUID()}@x.test`,
    confirmed: true,
    aal: 'aal1',
    ...over,
  };
  const cookie: string = randomUUID();
  sessions.set(cookie, s);
  return { ...s, cookie };
}
type User = ReturnType<typeof login>;

function req(method: string, path: string, user: User | null, body?: unknown) {
  return new NextRequest(`${ORIGIN}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined && !Buffer.isBuffer(body)
        ? { 'content-type': 'application/json' }
        : {}),
      ...(user ? { cookie: 'sb-test-auth-token=' + user.cookie } : {}),
    },
    ...(body !== undefined
      ? { body: (Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body)) as BodyInit }
      : {}),
  });
}
const params = <T>(p: T) => ({ params: Promise.resolve(p) });
async function call(res: Promise<NextResponse>) {
  const r = await res;
  return { status: r.status, body: await r.json() };
}

const routes = {
  orgs: () => import('../app/api/organizations/route'),
  create: () => import('../app/api/organizations/[orgId]/imports/route'),
  status: () => import('../app/api/organizations/[orgId]/imports/[jobId]/route'),
  part: () => import('../app/api/organizations/[orgId]/imports/[jobId]/parts/[partNumber]/route'),
  finalize: () => import('../app/api/organizations/[orgId]/imports/[jobId]/finalize/route'),
  declaration: () => import('../app/api/organizations/[orgId]/imports/[jobId]/declaration/route'),
  cancel: () => import('../app/api/organizations/[orgId]/imports/[jobId]/cancel/route'),
  diagnostics: () => import('../app/api/organizations/[orgId]/imports/[jobId]/diagnostics/route'),
  diagnosticsRows: () =>
    import('../app/api/organizations/[orgId]/imports/[jobId]/diagnostics/rows/route'),
};

async function ownerWithOrg() {
  const owner = login({ email: allowed });
  const { POST } = await routes.orgs();
  const r = await call(
    POST(req('POST', '/api/organizations', owner, { name: 'ACME', timezone: 'America/Sao_Paulo' })),
  );
  expect(r.status).toBe(201);
  return { owner, org: r.body.organizationId as string };
}

const CSV = Buffer.from('nome;email\nAna;ana@exemplo.test\n');
const COLUMN_MAP = {
  version: 1,
  fields: { name: 'nome', email: 'email' },
  columns: { nome: 'standard', email: 'standard' },
};

describe('rotas de importação (PR 2.5b)', () => {
  it('fluxo completo: criar → partes → finalizar → declarar → queued', async () => {
    const { owner, org } = await ownerWithOrg();
    const { POST: create } = await routes.create();
    const created = await call(
      create(
        req('POST', `/api/organizations/${org}/imports`, owner, {
          kind: 'contacts',
          sourceName: 'Base CRM',
        }),
        params({ orgId: org }),
      ),
    );
    expect(created.status).toBe(201);
    const jobId = created.body.jobId as string;

    const { PUT: putPart } = await routes.part();
    const half = Math.ceil(CSV.length / 2);
    const p1 = await call(
      putPart(
        req('PUT', `/x`, owner, CSV.subarray(0, half)),
        params({ orgId: org, jobId, partNumber: '1' }),
      ),
    );
    expect(p1.status).toBe(201);
    const p1dup = await call(
      putPart(
        req('PUT', `/x`, owner, CSV.subarray(0, half)),
        params({ orgId: org, jobId, partNumber: '1' }),
      ),
    );
    expect(p1dup.status).toBe(200);
    expect(p1dup.body.duplicate).toBe(true);
    const p2 = await call(
      putPart(
        req('PUT', `/x`, owner, CSV.subarray(half)),
        params({ orgId: org, jobId, partNumber: '2' }),
      ),
    );
    expect(p2.status).toBe(201);

    const { POST: finalize } = await routes.finalize();
    const fin = await call(finalize(req('POST', `/x`, owner), params({ orgId: org, jobId })));
    expect(fin.status).toBe(200);
    expect(fin.body.fileSha256).toBe(createHash('sha256').update(CSV).digest('hex'));
    expect(fin.body.rowCount).toBe(1);

    const { POST: declare } = await routes.declaration();
    const bad = await call(
      declare(
        req('POST', `/x`, owner, {
          declarationTextVersion: 'v999-nao-aprovada',
          columnMap: COLUMN_MAP,
        }),
        params({ orgId: org, jobId }),
      ),
    );
    expect(bad.status).toBe(422);
    expect(bad.body.error).toBe('declaration_version_not_approved');

    const ok = await call(
      declare(
        req('POST', `/x`, owner, {
          declarationTextVersion: 'test-v0',
          columnMap: COLUMN_MAP,
        }),
        params({ orgId: org, jobId }),
      ),
    );
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('queued');
    expect(ok.body.enqueue.outcome).toBe('published');

    const { GET: status } = await routes.status();
    const st = await call(status(req('GET', `/x`, owner), params({ orgId: org, jobId })));
    expect(st.status).toBe(200);
    expect(st.body.status).toBe('queued');
    expect(st.body.hasDeclaration).toBe(true);
  });

  it('isolamento: outra organização e anônimo não acessam o job', async () => {
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const { POST: create } = await routes.create();
    const created = await call(
      create(
        req('POST', `/x`, a.owner, { kind: 'contacts', sourceName: 'Base' }),
        params({ orgId: a.org }),
      ),
    );
    const jobId = created.body.jobId as string;
    const { GET: status } = await routes.status();
    const cross = await call(status(req('GET', `/x`, b.owner), params({ orgId: b.org, jobId })));
    expect(cross.status).toBe(404);
    const anon = await call(status(req('GET', `/x`, null), params({ orgId: a.org, jobId })));
    expect(anon.status).toBe(401);
  });

  it('cancelar durante o upload e recusar parte depois disso', async () => {
    const { owner, org } = await ownerWithOrg();
    const { POST: create } = await routes.create();
    const created = await call(
      create(
        req('POST', `/x`, owner, { kind: 'contacts', sourceName: 'Base' }),
        params({ orgId: org }),
      ),
    );
    const jobId = created.body.jobId as string;
    const { POST: cancel } = await routes.cancel();
    const c = await call(cancel(req('POST', `/x`, owner), params({ orgId: org, jobId })));
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('canceled');
    const { PUT: putPart } = await routes.part();
    const p = await call(
      putPart(
        req('PUT', `/x`, owner, Buffer.from('a;b\n')),
        params({ orgId: org, jobId, partNumber: '1' }),
      ),
    );
    expect(p.status).toBe(409);
  });
});

describe('listagem de importações (PR 2.6a)', () => {
  it('lista só a própria organização, informa versões do ambiente e exige sessão', async () => {
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const { GET: list, POST: create } = await routes.create();
    const mk = async (owner: User, org: string, sourceName: string) => {
      const r = await call(
        create(req('POST', `/x`, owner, { kind: 'contacts', sourceName }), params({ orgId: org })),
      );
      expect(r.status).toBe(201);
      return r.body.jobId as string;
    };
    const a1 = await mk(a.owner, a.org, 'Base A1');
    const a2 = await mk(a.owner, a.org, 'Base A2');
    const b1 = await mk(b.owner, b.org, 'Base B1');

    const listA = await call(list(req('GET', `/x`, a.owner), params({ orgId: a.org })));
    expect(listA.status).toBe(200);
    const idsA = (listA.body.jobs as { jobId: string }[]).map((j) => j.jobId);
    expect(idsA.sort()).toEqual([a1, a2].sort());
    expect(listA.body.declarationVersions).toContain('test-v0');
    const first = (listA.body.jobs as { sourceName: string | null }[])[0]!;
    expect(['Base A1', 'Base A2']).toContain(first.sourceName);

    const listB = await call(list(req('GET', `/x`, b.owner), params({ orgId: b.org })));
    expect((listB.body.jobs as { jobId: string }[]).map((j) => j.jobId)).toEqual([b1]);

    // Quem não é membro da organização não lista nada dela (404, sem revelar
    // a existência da organização — mesma convenção do status por job).
    const cross = await call(list(req('GET', `/x`, b.owner), params({ orgId: a.org })));
    expect(cross.status).toBe(404);

    const anon = await call(list(req('GET', `/x`, null), params({ orgId: a.org })));
    expect(anon.status).toBe(401);
  });
});

describe('diagnóstico A10 (PR 2.6b)', () => {
  it('membro lê o diagnóstico da própria importação; outra organização recebe 404', async () => {
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const { POST: create } = await routes.create();
    const created = await call(
      create(
        req('POST', `/x`, a.owner, { kind: 'contacts', sourceName: 'Diag' }),
        params({ orgId: a.org }),
      ),
    );
    const jobId = created.body.jobId as string;

    const { GET: diag } = await routes.diagnostics();
    const own = await call(diag(req('GET', `/x`, a.owner), params({ orgId: a.org, jobId })));
    expect(own.status).toBe(200);
    expect(own.body.jobId).toBe(jobId);
    expect(own.body.status).toBe('uploading');
    expect(own.body.stats).toBeNull();

    const cross = await call(diag(req('GET', `/x`, b.owner), params({ orgId: b.org, jobId })));
    expect(cross.status).toBe(404);

    const anon = await call(diag(req('GET', `/x`, null), params({ orgId: a.org, jobId })));
    expect(anon.status).toBe(401);

    const { GET: rows } = await routes.diagnosticsRows();
    const ownRows = await call(
      rows(req('GET', `/x?page=1&pageSize=5`, a.owner), params({ orgId: a.org, jobId })),
    );
    expect(ownRows.status).toBe(200);
    expect(ownRows.body.total).toBe(0);
    const crossRows = await call(rows(req('GET', `/x`, b.owner), params({ orgId: b.org, jobId })));
    expect(crossRows.status).toBe(404);
  });
});

describe('getJobById da web: executor transacional (SLOP-06b-2)', () => {
  it('com tx enxerga a linha não confirmada; sem tx não enxerga; rollback apaga', async () => {
    const { getDb } = await import('../lib/db');
    const { getImportPublisher, QUEUES } = await import('../lib/queue');
    const publisher = getImportPublisher();
    const id = randomUUID();
    const sentinel = new Error('rollback controlado (sentinela SLOP-06b-2)');
    const observed: { inside?: unknown; outside?: unknown } = {};

    const failure = await getDb()
      .transaction(async (tx) => {
        await tx.execute(sql`
          insert into pgboss.job (id, name, data, state)
          values (${id}, ${QUEUES.import.name}, ${JSON.stringify({ sentinel: true })}::jsonb, 'created')`);
        observed.inside = await publisher.getJobById(id, tx);
        observed.outside = await publisher.getJobById(id);
        throw sentinel;
      })
      .then(
        () => null,
        (err: unknown) => err,
      );

    expect(failure).toBe(sentinel);
    expect(observed.inside).toMatchObject({ id, name: QUEUES.import.name, state: 'created' });
    expect(observed.outside).toBeUndefined();
    expect(await publisher.getJobById(id)).toBeUndefined();
  });
});
