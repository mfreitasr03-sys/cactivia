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
            ? {
                data: {
                  claims: {
                    sub: s.id,
                    email: s.email,
                    aal: s.aal,
                    amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) }],
                  },
                },
                error: null,
              }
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
  await migratorDb.$client.end();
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
  suppressions: () => import('../app/api/organizations/[orgId]/suppressions/route'),
  suppressionRelease: () => import('../app/api/organizations/[orgId]/suppressions/[entryId]/route'),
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
import { resetSuppressionKeyringForTests } from '../lib/suppression';

// Leitura de verificação pelo migrador, com contexto de organização local à
// transação (RLS FORCE) — padrão de titular.int.
const migratorDb = createDatabase(
  process.env['DATABASE_URL_MIGRATOR']!,
  'test-web-suppressions-check',
);

async function countEntries(orgId: string): Promise<number> {
  return migratorDb.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.organization_id', ${orgId}, true)`);
    const { rows } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from app.suppression_entries where organization_id = ${orgId}`);
    return rows[0]!.n;
  });
}

describe('rotas de supressão (PR 2.7a)', () => {
  it('cria e libera block; resposta sem destino/HMAC; não-membro 404; anônimo 401', async () => {
    useTestEnv({ ORG_CREATION_ALLOWED_EMAILS: allowed });
    resetSuppressionKeyringForTests();
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const { POST: create } = await routes.suppressions();
    const payload = {
      valueKind: 'phone',
      value: '+5511987654321',
      channel: 'whatsapp',
      purpose: 'commercial_reactivation',
      reason: 'opt_out',
    };
    const created = await call(
      create(req('POST', '/x', a.owner, payload), params({ orgId: a.org })),
    );
    expect(created.status).toBe(201);
    const serialized = JSON.stringify(created.body);
    expect(serialized).not.toContain('5511987654321');
    expect(created.body.entryId).toBeTruthy();

    // Payload tentando falsificar o revisor: campos extras são ignorados e o
    // release usa o usuário autenticado.
    const { POST: release } = await routes.suppressionRelease();
    const released = await call(
      release(
        req('POST', '/x', a.owner, {
          justification: 'revisão registrada',
          reviewedBy: b.owner.id,
          organizationId: b.org,
        }),
        params({ orgId: a.org, entryId: created.body.entryId }),
      ),
    );
    expect(released.status).toBe(201);

    const cross = await call(create(req('POST', '/x', b.owner, payload), params({ orgId: a.org })));
    expect(cross.status).toBe(404);
    const anon = await call(create(req('POST', '/x', null, payload), params({ orgId: a.org })));
    expect(anon.status).toBe(401);
  });

  it('criação manual com reason erasure é 400 e não grava; opt_out cria (controle)', async () => {
    useTestEnv({ ORG_CREATION_ALLOWED_EMAILS: allowed });
    resetSuppressionKeyringForTests();
    const a = await ownerWithOrg();
    const { POST: create } = await routes.suppressions();
    const payload = {
      valueKind: 'phone',
      value: '+5511912345678',
      channel: 'whatsapp',
      purpose: 'commercial_reactivation',
    };

    // 'erasure' é motivo exclusivo da exclusão do titular (D12), nunca manual.
    const erasure = await call(
      create(
        req('POST', '/x', a.owner, { ...payload, reason: 'erasure' }),
        params({ orgId: a.org }),
      ),
    );
    expect(erasure.status).toBe(400);
    expect(erasure.body.error).toBe('invalid_input');
    expect(await countEntries(a.org)).toBe(0);

    // Controle: o mesmo payload, só com outro motivo, é aceito — o 400 acima
    // vem do motivo, não de payload, keyring ou autenticação inválidos.
    const control = await call(
      create(
        req('POST', '/x', a.owner, { ...payload, reason: 'opt_out' }),
        params({ orgId: a.org }),
      ),
    );
    expect(control.status).toBe(201);
    expect(await countEntries(a.org)).toBe(1);
  });

  it('sem keyring configurado, a criação falha fechada (503)', async () => {
    useTestEnv({ ORG_CREATION_ALLOWED_EMAILS: allowed });
    delete process.env.SUPPRESSION_HMAC_KEYS;
    delete process.env.SUPPRESSION_HMAC_CURRENT_VERSION;
    resetSuppressionKeyringForTests();
    const a = await ownerWithOrg();
    const { POST: create } = await routes.suppressions();
    const res = await call(
      create(
        req('POST', '/x', a.owner, {
          valueKind: 'email',
          value: 'x@x.com',
          channel: 'email',
          purpose: 'commercial_reactivation',
          reason: 'opt_out',
        }),
        params({ orgId: a.org }),
      ),
    );
    expect(res.status).toBe(503);
  });
});
