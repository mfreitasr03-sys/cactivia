import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOrganization } from '@retorna/core/tenancy';
import { useTestEnv } from './setup-env';

// Sessão simulada: o cookie "sb-test-auth-token" aponta para um usuário registrado aqui.
const sessions = new Map<string, { id: string; email: string }>();
let cookieValue = '';
vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: () => (cookieValue ? [{ name: 'sb-test-auth-token', value: cookieValue }] : []),
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error('REDIRECT'), { to });
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _u: string,
    _k: string,
    o: { cookies: { getAll: () => { value: string }[] } },
  ) => ({
    auth: {
      getClaims: async () => {
        const s = sessions.get(o.cookies.getAll()[0]?.value ?? '');
        return s
          ? { data: { claims: { sub: s.id, email: s.email, aal: 'aal1' } }, error: null }
          : { data: null, error: new Error('x') };
      },
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({
          data: { currentLevel: 'aal1', nextLevel: 'aal1' },
          error: null,
        }),
      },
      // Páginas revalidam a sessão no Auth (getUser).
      getUser: async () => {
        const s = sessions.get(o.cookies.getAll()[0]?.value ?? '');
        return s
          ? {
              data: { user: { id: s.id, email: s.email, email_confirmed_at: '2026-01-01' } },
              error: null,
            }
          : { data: { user: null }, error: new Error('x') };
      },
    },
  }),
}));

beforeAll(() => useTestEnv());
afterAll(async () => (await import('../lib/db')).getDb().$client.end());

function as(user: { id: string; email: string } | null) {
  if (!user) return void (cookieValue = '');
  cookieValue = randomUUID();
  sessions.set(cookieValue, user);
}
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: Error & { to?: string }) => (e.message === 'REDIRECT' ? `redirect:${e.to}` : e.message),
  );

describe('proteção das páginas', () => {
  it('sem sessão: redireciona para /entrar com retorno ao caminho', async () => {
    const { requireSessionPage } = await import('../lib/auth/page');
    as(null);
    expect(await outcome(requireSessionPage('/organizacoes'))).toBe(
      'redirect:/entrar?next=%2Forganizacoes',
    );
    expect(await outcome(requireSessionPage('//evil.test'))).toBe('redirect:/entrar?next=%2F');
  });

  it('organização: membro ativo entra; não membro, suspenso e organização suspensa → 404', async () => {
    const { requireMemberPage } = await import('../lib/auth/page');
    const { getDb } = await import('../lib/db');
    const owner = { id: randomUUID(), email: `${randomUUID()}@x.test` };
    const { organizationId: org } = await createOrganization(
      getDb(),
      owner,
      { name: 'Pg', timezone: 'UTC' },
      { allowedEmails: [owner.email] },
    );

    as(owner);
    const ok = await requireMemberPage(org, `/o/${org}`);
    expect(ok).toMatchObject({ role: 'owner', organization: { id: org, name: 'Pg' } });

    as({ id: randomUUID(), email: 'x@x.test' });
    expect(await outcome(requireMemberPage(org, `/o/${org}`))).toBe('NOT_FOUND');
    as(owner);
    expect(await outcome(requireMemberPage('nao-uuid', '/o/x'))).toBe('NOT_FOUND');

    const { withMember } = await import('@retorna/db');
    await withMember(getDb(), { organizationId: org, userId: owner.id }, (tx) =>
      tx.execute(sql`update app.organizations set status = 'suspended' where id = ${org}`),
    );
    expect(await outcome(requireMemberPage(org, `/o/${org}`))).toBe('NOT_FOUND');

    as(null);
    expect(await outcome(requireMemberPage(org, `/o/${org}/membros`))).toBe(
      `redirect:/entrar?next=${encodeURIComponent(`/o/${org}/membros`)}`,
    );
  });
});
