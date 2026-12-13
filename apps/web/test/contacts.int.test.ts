import { randomUUID } from 'node:crypto';
import { NextRequest, type NextResponse } from 'next/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestEnv } from './setup-env';

/**
 * Etapa 2, PR 2.6c: rotas de contatos (lista mascarada e detalhe) com
 * Supabase simulado e banco real — mesmo padrão de imports.int.test.ts.
 * A massa é semeada pelo papel de migração; as respostas verificadas são
 * as efetivamente serializadas pelas rotas.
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
  contacts: () => import('../app/api/organizations/[orgId]/contacts/route'),
  contact: () => import('../app/api/organizations/[orgId]/contacts/[contactId]/route'),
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

import { sql } from 'drizzle-orm';
import { createDatabase } from '@retorna/db';

const migratorDb = createDatabase(process.env['DATABASE_URL_MIGRATOR']!, 'test-web-contacts-seed');

async function seedContact(orgId: string): Promise<string> {
  return migratorDb.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.organization_id', ${orgId}, true)`);
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into app.contacts (organization_id, full_name, universe)
      values (${orgId}, 'Contato Rota', 'lead') returning id`);
    const contactId = rows[0]!.id;
    await tx.execute(sql`
      insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
      values (${orgId}, ${contactId}, 'email', 'pessoa.secreta@empresa.com'),
             (${orgId}, ${contactId}, 'phone', '+5511987654321')`);
    return contactId;
  });
}

describe('rotas de contatos (PR 2.6c)', () => {
  it('lista e detalhe serializados sem PII completa e sem raw (máscara também na API)', async () => {
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const contactId = await seedContact(a.org);

    const { GET: list } = await routes.contacts();
    const own = await call(list(req('GET', '/x', a.owner), params({ orgId: a.org })));
    expect(own.status).toBe(200);
    const serialized = JSON.stringify(own.body);
    expect(serialized).not.toContain('pessoa.secreta@empresa.com');
    expect(serialized).not.toContain('5511987654321');
    expect(serialized).not.toContain('"raw"');
    expect(serialized).toContain('p•••@empresa.com');
    expect(serialized).toContain('4321');
    expect(own.body.contacts[0].permissionState).toBe('no_evidence');

    const { GET: detail } = await routes.contact();
    const ownDetail = await call(
      detail(req('GET', '/x', a.owner), params({ orgId: a.org, contactId })),
    );
    expect(ownDetail.status).toBe(200);
    // No detalhe, nem o dono recebe o canal completo: só mascarado.
    expect(JSON.stringify(ownDetail.body)).not.toContain('pessoa.secreta@empresa.com');
    expect(JSON.stringify(ownDetail.body)).not.toContain('5511987654321');
    expect(JSON.stringify(ownDetail.body)).toContain('p•••@empresa.com');
    expect(ownDetail.body.channels[0]).not.toHaveProperty('value');
    expect(JSON.stringify(ownDetail.body)).not.toContain('"raw"');

    const cross = await call(
      detail(req('GET', '/x', b.owner), params({ orgId: b.org, contactId })),
    );
    expect(cross.status).toBe(404);
    const missing = await call(
      detail(req('GET', '/x', a.owner), params({ orgId: a.org, contactId: randomUUID() })),
    );
    expect(missing.status).toBe(404);
    const anon = await call(list(req('GET', '/x', null), params({ orgId: a.org })));
    expect(anon.status).toBe(401);
    const crossList = await call(list(req('GET', '/x', b.owner), params({ orgId: a.org })));
    expect(crossList.status).toBe(404);
  });
});
