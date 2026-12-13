import { randomUUID } from 'node:crypto';
import { NextRequest, type NextResponse } from 'next/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestEnv } from './setup-env';

/**
 * Supabase simulado: só reconhece cookies de sessões registradas aqui (equivale a
 * um token com assinatura válida). Cookie desconhecido = token inválido. Banco real.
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
  return { ...s, cookie, session: s };
}
type User = { id: string; email: string; cookie: string; session: FakeSession };

function req(method: string, path: string, user?: User | null, body?: unknown) {
  return new NextRequest(`${ORIGIN}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      ...(user ? { cookie: `sb-test-auth-token=${user.cookie}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
const params = <T>(p: T) => ({ params: Promise.resolve(p) });
async function call(res: Promise<NextResponse>) {
  const r = await res;
  expect(r.headers.get('cache-control')).toBe('private, no-store');
  return { status: r.status, body: await r.json() };
}

const routes = {
  me: () => import('../app/api/me/route'),
  orgs: () => import('../app/api/organizations/route'),
  invites: () => import('../app/api/organizations/[orgId]/invitations/route'),
  accept: () => import('../app/api/invitations/accept/route'),
  member: () => import('../app/api/organizations/[orgId]/members/[userId]/route'),
  members: () => import('../app/api/organizations/[orgId]/members/route'),
};

async function createOrg(owner: User) {
  const { POST } = await routes.orgs();
  return call(
    POST(req('POST', '/api/organizations', owner, { name: 'ACME', timezone: 'America/Sao_Paulo' })),
  );
}
async function ownerWithOrg() {
  const owner = login({ email: allowed });
  const r = await createOrg(owner);
  expect(r.status).toBe(201);
  return { owner, org: r.body.organizationId as string };
}
async function invite(org: string, by: User, email: string, role: string) {
  const { POST } = await routes.invites();
  return call(
    POST(
      req('POST', `/api/organizations/${org}/invitations`, by, { email, role }),
      params({ orgId: org }),
    ),
  );
}
async function accept(user: User, org: string, token: string) {
  const { POST } = await routes.accept();
  return call(POST(req('POST', '/api/invitations/accept', user, { organizationId: org, token })));
}
async function addMember(org: string, owner: User, role: string) {
  const u = login();
  const inv = await invite(org, owner, u.email, role);
  expect((await accept(u, org, inv.body.token)).status).toBe(200);
  return u;
}

describe('sem sessão válida', () => {
  it('toda rota responde 401, inclusive com cookie adulterado', async () => {
    const org = randomUUID();
    const target = randomUUID();
    const forged = { ...login(), cookie: 'cookie-adulterado' };
    for (const who of [null, forged]) {
      const r = [
        await call((await routes.me()).GET(req('GET', '/api/me', who))),
        await call(
          (await routes.orgs()).POST(
            req('POST', '/api/organizations', who, { name: 'X', timezone: 'UTC' }),
          ),
        ),
        await call(
          (await routes.invites()).POST(
            req('POST', `/api/organizations/${org}/invitations`, who, {}),
            params({ orgId: org }),
          ),
        ),
        await call((await routes.accept()).POST(req('POST', '/api/invitations/accept', who, {}))),
        await call(
          (await routes.members()).GET(
            req('GET', `/api/organizations/${org}/members`, who),
            params({ orgId: org }),
          ),
        ),
        await call(
          (await routes.member()).PATCH(
            req('PATCH', `/api/organizations/${org}/members/${target}`, who, { role: 'viewer' }),
            params({ orgId: org, userId: target }),
          ),
        ),
        await call(
          (await routes.member()).DELETE(
            req('DELETE', `/api/organizations/${org}/members/${target}`, who),
            params({ orgId: org, userId: target }),
          ),
        ),
      ];
      expect(r.map((x) => x.status)).toEqual([401, 401, 401, 401, 401, 401, 401]);
    }
  });

  it('sessão encerrada no servidor bloqueia alterações (getUser)', async () => {
    const { owner } = await ownerWithOrg();
    owner.session.revoked = true;
    expect((await createOrg(owner)).status).toBe(401);
  });
});

describe('organizações e identidade', () => {
  it('cria organização com o usuário da sessão; campos de identidade no corpo são ignorados', async () => {
    const owner = login({ email: allowed });
    const { POST } = await routes.orgs();
    const r = await call(
      POST(
        req('POST', '/api/organizations', owner, {
          name: 'ACME',
          timezone: 'UTC',
          created_by: randomUUID(),
          userId: randomUUID(),
          email: 'outro@x.test',
        }),
      ),
    );
    expect(r.status).toBe(201);
    const me = await call((await routes.me()).GET(req('GET', '/api/me', owner)));
    expect(me.body.user.id).toBe(owner.id);
    expect(me.body.organizations).toEqual([
      expect.objectContaining({ id: r.body.organizationId, role: 'owner' }),
    ]);
  });

  it('fora da lista permitida → 403; e-mail não confirmado → 403', async () => {
    expect((await createOrg(login())).body.error).toBe('org_creation_not_allowed');
    const r = await createOrg(login({ email: allowed, confirmed: false }));
    expect(r).toEqual({ status: 403, body: { error: 'email_not_confirmed' } });
  });

  it('/api/me lista só as organizações do usuário da sessão', async () => {
    await ownerWithOrg();
    const outsider = login();
    const me = await call((await routes.me()).GET(req('GET', '/api/me', outsider)));
    expect(me.body.organizations).toEqual([]);
  });
});

describe('convites pela API', () => {
  it('owner convida; o token volta uma vez; a organização vem da URL, não do corpo', async () => {
    const { owner, org } = await ownerWithOrg();
    const other = await ownerWithOrg();
    const u = login();
    const { POST } = await routes.invites();
    const r = await call(
      POST(
        req('POST', `/api/organizations/${org}/invitations`, owner, {
          email: u.email,
          role: 'viewer',
          organizationId: other.org,
        }),
        params({ orgId: org }),
      ),
    );
    expect(r.status).toBe(201);
    expect((await accept(u, other.org, r.body.token)).status).toBe(409);
    expect((await accept(u, org, r.body.token)).body).toMatchObject({
      organizationId: org,
      role: 'viewer',
    });
  });

  it('viewer → 403; não membro → 404', async () => {
    const { owner, org } = await ownerWithOrg();
    const viewer = await addMember(org, owner, 'viewer');
    expect((await invite(org, viewer, login().email, 'viewer')).status).toBe(403);
    expect(await invite(org, login(), login().email, 'viewer')).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
  });

  it('aceite: e-mail diferente → 409; não confirmado → 403', async () => {
    const { owner, org } = await ownerWithOrg();
    const target = login();
    const inv = await invite(org, owner, target.email, 'viewer');
    expect((await accept(login(), org, inv.body.token)).body.error).toBe(
      'invitation_email_mismatch',
    );
    const unconfirmed = login({ email: target.email, confirmed: false });
    expect((await accept(unconfirmed, org, inv.body.token)).body.error).toBe('email_not_confirmed');
  });
});

describe('membros pela API', () => {
  it('owner altera papel e remove; último owner → 409; não membro → 404', async () => {
    const { owner, org } = await ownerWithOrg();
    const m = await addMember(org, owner, 'viewer');
    const { PATCH, DELETE } = await routes.member();
    const patch = (who: User, uid: string, role: string) =>
      call(
        PATCH(
          req('PATCH', `/api/organizations/${org}/members/${uid}`, who, { role }),
          params({ orgId: org, userId: uid }),
        ),
      );
    expect((await patch(owner, m.id, 'sales')).body).toEqual({ changed: true });
    expect((await patch(owner, owner.id, 'admin')).body.error).toBe('last_owner');
    expect((await patch(login(), m.id, 'admin')).status).toBe(404);
    const del = await call(
      DELETE(
        req('DELETE', `/api/organizations/${org}/members/${m.id}`, owner),
        params({ orgId: org, userId: m.id }),
      ),
    );
    expect(del).toEqual({ status: 200, body: { status: 'removed' } });
  });

  it('MFA exigido: owner aal1 → 403 mfa_required; aal2 → permitido', async () => {
    const { owner, org } = await ownerWithOrg();
    const m = await addMember(org, owner, 'viewer');
    useTestEnv({ ORG_CREATION_ALLOWED_EMAILS: allowed, AUTH_REQUIRE_MFA_FOR_ADMINS: 'true' });
    const { PATCH } = await routes.member();
    const patch = (who: User) =>
      call(
        PATCH(
          req('PATCH', `/api/organizations/${org}/members/${m.id}`, who, { role: 'sales' }),
          params({ orgId: org, userId: m.id }),
        ),
      );
    expect(await patch(owner)).toEqual({ status: 403, body: { error: 'mfa_required' } });
    owner.session.aal = 'aal2';
    expect((await patch(owner)).status).toBe(200);
  });
});

describe('listagem de membros e criação permitida', () => {
  it('membro lista; não membro → 404; lista permitida não vai ao cliente', async () => {
    const { owner, org } = await ownerWithOrg();
    const viewer = await addMember(org, owner, 'viewer');
    const { GET } = await routes.members();
    const list = (who: User) =>
      call(GET(req('GET', `/api/organizations/${org}/members`, who), params({ orgId: org })));
    const r = await list(viewer);
    expect(r.status).toBe(200);
    expect(r.body.viewerRole).toBe('viewer');
    expect(r.body.members.map((m: { userId: string }) => m.userId)).toEqual(
      expect.arrayContaining([owner.id, viewer.id]),
    );
    expect((await list(login())).status).toBe(404);

    const meOwner = await call((await routes.me()).GET(req('GET', '/api/me', owner)));
    expect(meOwner.body.canCreateOrganization).toBe(true);
    const meViewer = await call((await routes.me()).GET(req('GET', '/api/me', viewer)));
    expect(meViewer.body.canCreateOrganization).toBe(false);
    expect(JSON.stringify(meViewer.body)).not.toContain(allowed);
  });
});
