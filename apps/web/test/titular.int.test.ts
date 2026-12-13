import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest, type NextResponse } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestEnv } from './setup-env';

/**
 * Porta do titular (2.7c-4): exportação e solicitação de exclusão de um
 * contato — owner/admin com autenticação recente, canais mascarados,
 * auditoria sem PII, cross-org 404 e exclusão idempotente. Supabase
 * simulado (com claim `amr`) e banco real, padrão de contacts.int.
 */
interface FakeSession {
  id: string;
  email: string;
  confirmed: boolean;
  aal: 'aal1' | 'aal2';
  /** Segundos desde epoch da última autenticação (claim amr). */
  authenticatedAtSec: number;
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
                    amr: [{ method: 'password', timestamp: s.authenticatedAtSec }],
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
          if (!s) return { data: { user: null }, error: new Error('session_not_found') };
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

// Chave de assinatura da exclusão (teste): pública registrada via
// migrador, privada só no ambiente do processo — padrão erasure.int.
const SIGN_SEED = randomBytes(32);
process.env['ERASURE_SIGNING_KEY_ID'] = 'test-titular-k1';
process.env['ERASURE_SIGNING_PRIVATE_KEY'] = SIGN_SEED.toString('base64');

import { sql } from 'drizzle-orm';
import { createDatabase } from '@retorna/db';
import { publicKeyFromSeed } from '@retorna/core/policy';

const migratorDb = createDatabase(process.env['DATABASE_URL_MIGRATOR']!, 'test-web-titular-seed');

beforeAll(async () => {
  await migratorDb.execute(sql`delete from ops.erasure_signing_keys`);
  await migratorDb.execute(sql`
    insert into ops.erasure_signing_keys (key_id, public_key, status)
    values ('test-titular-k1', ${publicKeyFromSeed(SIGN_SEED)}, 'current')`);
});

function login(over: Partial<FakeSession> = {}) {
  const s: FakeSession = {
    id: randomUUID(),
    email: `${randomUUID()}@x.test`,
    confirmed: true,
    aal: 'aal1',
    authenticatedAtSec: Math.floor(Date.now() / 1000),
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
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(user ? { cookie: `sb-test-auth-token=${user.cookie}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
const params = <T>(p: T) => ({ params: Promise.resolve(p) });
async function call(res: Promise<NextResponse>) {
  const r = await res;
  return { status: r.status, body: await r.json(), headers: r.headers };
}

async function ownerWithOrg() {
  const owner = login({ email: allowed });
  const { POST } = await import('../app/api/organizations/route');
  const r = await call(
    POST(req('POST', '/api/organizations', owner, { name: 'ACME', timezone: 'America/Sao_Paulo' })),
  );
  expect(r.status).toBe(201);
  return { owner, org: r.body.organizationId as string };
}

async function seedContact(orgId: string): Promise<string> {
  return migratorDb.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.organization_id', ${orgId}, true)`);
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into app.contacts (organization_id, full_name, universe)
      values (${orgId}, 'Titular Teste', 'lead') returning id`);
    const contactId = rows[0]!.id;
    await tx.execute(sql`
      insert into app.contact_channels (organization_id, contact_id, channel, value_normalized)
      values (${orgId}, ${contactId}, 'email', 'pessoa.secreta@empresa.com'),
             (${orgId}, ${contactId}, 'phone', '+5511987654321')`);
    return contactId;
  });
}

async function demote(orgId: string, userId: string, role: string) {
  await migratorDb.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.organization_id', ${orgId}, true)`);
    await tx.execute(sql`
      update app.memberships set role = ${role}
       where organization_id = ${orgId} and user_id = ${userId}`);
  });
}

describe('porta do titular (2.7c-4)', () => {
  it('exportação: owner com reauth recebe JSON mascarado e auditado; cross-org 404', async () => {
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const contactId = await seedContact(a.org);
    const { GET } =
      await import('../app/api/organizations/[orgId]/contacts/[contactId]/export/route');

    const own = await call(GET(req('GET', '/x', a.owner), params({ orgId: a.org, contactId })));
    expect(own.status).toBe(200);
    expect(own.headers.get('content-disposition')).toContain('contact-export.json');
    const serialized = JSON.stringify(own.body);
    expect(serialized).toContain('Titular Teste');
    expect(serialized).not.toContain('pessoa.secreta@empresa.com');
    expect(serialized).not.toContain('5511987654321');
    expect(serialized).toContain('p•••@empresa.com');
    expect(serialized).not.toContain('"raw"');
    // Cortes declarados no próprio payload.
    expect(own.body.scope.channelsMasked).toBe(true);
    expect(own.body.scope.permissions).toBe('current_only_superseded_excluded');
    expect(own.body.scope.deals).toMatchObject({
      returned: 0,
      total: 0,
      limit: 20,
      truncated: false,
    });
    expect(own.body.scope.timeline).toMatchObject({ limit: 10, truncated: false });
    expect(own.body.scope.omitted).toContain('raw_import_values');
    expect(own.body.scope.omitted).toContain('whatsapp_approaches_and_message_bodies');

    const cross = await call(GET(req('GET', '/x', b.owner), params({ orgId: b.org, contactId })));
    expect(cross.status).toBe(404);

    const invalidUuid = await call(
      GET(req('GET', '/x', a.owner), params({ orgId: a.org, contactId: 'nao-uuid' })),
    );
    expect(invalidUuid.status).toBe(404);

    // Auditoria gravada, só contagens (sem PII).
    const audit = await migratorDb.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.organization_id', ${a.org}, true)`);
      return tx.execute<{ metadata: Record<string, unknown> }>(sql`
        select metadata from app.audit_log
         where action = 'contact.exported' and entity_id = ${contactId}`);
    });
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.metadata).toEqual({ channelCount: 2, permissionCount: 0 });
  });

  it('exportação e exclusão exigem reauth recente e papel owner/admin', async () => {
    const a = await ownerWithOrg();
    const contactId = await seedContact(a.org);
    const stale = { ...a.owner, cookie: randomUUID() };
    sessions.set(stale.cookie, {
      ...a.owner,
      authenticatedAtSec: Math.floor(Date.now() / 1000) - 3600,
    });
    const { GET } =
      await import('../app/api/organizations/[orgId]/contacts/[contactId]/export/route');
    const { POST } =
      await import('../app/api/organizations/[orgId]/contacts/[contactId]/erasure/route');
    expect(
      (await call(GET(req('GET', '/x', stale), params({ orgId: a.org, contactId })))).status,
    ).toBe(403);
    expect(
      (await call(POST(req('POST', '/x', stale, {}), params({ orgId: a.org, contactId })))).status,
    ).toBe(403);

    await demote(a.org, a.owner.id, 'operator');
    const forbiddenExport = await call(
      GET(req('GET', '/x', a.owner), params({ orgId: a.org, contactId })),
    );
    expect(forbiddenExport.status).toBe(403);
    expect(forbiddenExport.body.error).toBe('forbidden');
    const forbiddenErasure = await call(
      POST(req('POST', '/x', a.owner, {}), params({ orgId: a.org, contactId })),
    );
    expect(forbiddenErasure.status).toBe(403);
  });

  it('exclusão: apaga pela cadeia existente e repetir é idempotente', async () => {
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const contactId = await seedContact(a.org);
    const { POST } =
      await import('../app/api/organizations/[orgId]/contacts/[contactId]/erasure/route');

    const cross = await call(
      POST(req('POST', '/x', b.owner, {}), params({ orgId: b.org, contactId })),
    );
    expect(cross.status).toBe(404);

    const badBody = await call(
      POST(
        req('POST', '/x', a.owner, { reasonCode: 'qualquer' }),
        params({ orgId: a.org, contactId }),
      ),
    );
    expect(badBody.status).toBe(400);

    const erased = await call(
      POST(
        req('POST', '/x', a.owner, { reasonCode: 'titular_request', requestRef: 'req-titular-1' }),
        params({ orgId: a.org, contactId }),
      ),
    );
    expect(erased.status).toBe(200);
    expect(erased.body.status).toBe('erased');

    const again = await call(
      POST(req('POST', '/x', a.owner, {}), params({ orgId: a.org, contactId })),
    );
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('already_erased');

    const never = await call(
      POST(req('POST', '/x', a.owner, {}), params({ orgId: a.org, contactId: randomUUID() })),
    );
    expect(never.status).toBe(404);
  });
});
