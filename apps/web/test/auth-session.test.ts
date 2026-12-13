import { describe, expect, it, vi } from 'vitest';
import { AuthError } from '../lib/auth/errors';
import { mfaRequired } from '../lib/auth/member';
import { assertRecentAuthentication, requireUser } from '../lib/auth/session';
import type { AuthClient } from '../lib/supabase/server';

const ID = '7b1d3c4e-1111-4abc-8def-0123456789ab';

function fakeClient(opts: {
  claims?: Record<string, unknown> | null;
  claimsError?: boolean;
  user?: { id: string; email?: string; email_confirmed_at?: string | null } | null;
  userError?: boolean;
  nextLevel?: 'aal1' | 'aal2';
  aalError?: boolean;
}) {
  const getClaims = vi.fn(async () => ({
    data: opts.claims ? { claims: opts.claims } : null,
    error: opts.claimsError ? new Error('invalid') : null,
  }));
  const getUser = vi.fn(async () => ({
    data: { user: opts.user ?? null },
    error: opts.userError ? new Error('session_not_found') : null,
  }));
  const getAuthenticatorAssuranceLevel = vi.fn(async () => ({
    data: opts.aalError ? null : { currentLevel: 'aal1', nextLevel: opts.nextLevel ?? 'aal1' },
    error: opts.aalError ? new Error('mfa down') : null,
  }));
  return {
    client: {
      auth: { getClaims, getUser, mfa: { getAuthenticatorAssuranceLevel } },
    } as unknown as AuthClient,
    getClaims,
    getUser,
  };
}

const code = async (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e) => (e instanceof AuthError ? e.code : String(e)),
  );

describe('requireUser', () => {
  it('sem sessão, token inválido ou expirado → unauthenticated', async () => {
    expect(await code(requireUser(fakeClient({ claims: null }).client))).toBe('unauthenticated');
    expect(await code(requireUser(fakeClient({ claimsError: true }).client))).toBe(
      'unauthenticated',
    );
    expect(
      await code(
        requireUser(fakeClient({ claims: { sub: 'nao-uuid', email: 'a@x.test' } }).client),
      ),
    ).toBe('unauthenticated');
  });

  it('sessão anônima → unauthenticated', async () => {
    const { client } = fakeClient({ claims: { sub: ID, email: 'a@x.test', is_anonymous: true } });
    expect(await code(requireUser(client))).toBe('unauthenticated');
  });

  it('leitura usa só getClaims; identidade vem do token', async () => {
    const f = fakeClient({ claims: { sub: ID, email: 'A@X.test', aal: 'aal1' } });
    expect(await requireUser(f.client)).toEqual({
      id: ID,
      email: 'a@x.test',
      aal: 'aal1',
      emailConfirmed: null,
      authenticatedAt: null,
      stepUpRequired: false,
    });
    expect(f.getUser).not.toHaveBeenCalled();
  });

  it('alteração revalida com getUser; sessão encerrada no servidor → unauthenticated', async () => {
    const f = fakeClient({ claims: { sub: ID, email: 'a@x.test' }, userError: true });
    expect(await code(requireUser(f.client, { revalidate: true }))).toBe('unauthenticated');
    expect(f.getUser).toHaveBeenCalledOnce();
  });

  it('getUser de outro usuário que não o do token → unauthenticated', async () => {
    const f = fakeClient({
      claims: { sub: ID, email: 'a@x.test' },
      user: { id: '00000000-0000-4000-8000-000000000000', email: 'b@x.test' },
    });
    expect(await code(requireUser(f.client, { revalidate: true }))).toBe('unauthenticated');
  });

  it('e-mail não confirmado é recusado quando exigido', async () => {
    const f = fakeClient({
      claims: { sub: ID, email: 'a@x.test' },
      user: { id: ID, email: 'a@x.test', email_confirmed_at: null },
    });
    expect(await code(requireUser(f.client, { requireConfirmedEmail: true }))).toBe(
      'email_not_confirmed',
    );
  });

  it('e-mail confirmado e revalidado: usa o e-mail do servidor de Auth', async () => {
    const f = fakeClient({
      claims: { sub: ID, email: 'antigo@x.test', aal: 'aal2' },
      user: { id: ID, email: 'Atual@x.test', email_confirmed_at: '2026-01-01' },
    });
    expect(await requireUser(f.client, { requireConfirmedEmail: true })).toEqual({
      id: ID,
      email: 'atual@x.test',
      aal: 'aal2',
      emailConfirmed: true,
      authenticatedAt: null,
      stepUpRequired: false,
    });
  });
});

describe('authenticatedAt (claim amr, Pacote B)', () => {
  it('usa o método mais recente do amr; sem amr → null (falha fechado)', async () => {
    const ts = Math.floor(Date.now() / 1000);
    const f = fakeClient({
      claims: {
        sub: ID,
        email: 'a@x.test',
        amr: [
          { method: 'password', timestamp: ts - 3600 },
          { method: 'totp', timestamp: ts - 60 },
        ],
      },
    });
    expect((await requireUser(f.client)).authenticatedAt).toEqual(new Date((ts - 60) * 1000));
    const g = fakeClient({ claims: { sub: ID, email: 'a@x.test', amr: 'lixo' } });
    expect((await requireUser(g.client)).authenticatedAt).toBeNull();
  });
});

describe('step-up obrigatório para quem tem fator (Pacote C)', () => {
  const claims = { sub: ID, email: 'a@x.test', aal: 'aal1' };
  it('aal1 com fator verificado não acessa (página/API de organização)', async () => {
    const f = fakeClient({ claims, nextLevel: 'aal2' });
    expect(await code(requireUser(f.client))).toBe('mfa_required');
  });
  it('exceção Conta/verify permite e marca stepUpRequired', async () => {
    const f = fakeClient({ claims, nextLevel: 'aal2' });
    const user = await requireUser(f.client, { allowMfaStepUp: true });
    expect(user.stepUpRequired).toBe(true);
  });
  it('erro ao consultar o nível falha fechado', async () => {
    const f = fakeClient({ claims, aalError: true });
    expect(await code(requireUser(f.client))).toBe('mfa_required');
  });
  it('sessão aal2 não consulta o nível', async () => {
    const f = fakeClient({ claims: { ...claims, aal: 'aal2' }, aalError: true });
    expect((await requireUser(f.client)).stepUpRequired).toBe(false);
  });
});

describe('autenticação recente (amr ≤ 10 min)', () => {
  const base = {
    id: ID,
    email: 'a@x.test',
    aal: 'aal2' as const,
    emailConfirmed: true,
    stepUpRequired: false,
  };
  it('recente passa; antiga, futura além da tolerância e ausente recusam', () => {
    const now = Date.now();
    expect(() =>
      assertRecentAuthentication({ ...base, authenticatedAt: new Date(now - 9 * 60_000) }, now),
    ).not.toThrow();
    for (const at of [new Date(now - 11 * 60_000), new Date(now + 120_000), null]) {
      expect(() => assertRecentAuthentication({ ...base, authenticatedAt: at }, now)).toThrow(
        expect.objectContaining({ code: 'reauth_required' }),
      );
    }
  });
});

describe('política de MFA', () => {
  const roles = ['owner', 'admin', 'operator', 'sales', 'viewer'] as const;
  it.each(roles)('%s: exigência desativada nunca bloqueia', (role) => {
    expect(mfaRequired(role, 'aal1', false)).toBe(false);
  });
  it.each(roles)('%s: exigência ativa bloqueia só owner/admin sem aal2', (role) => {
    const admin = role === 'owner' || role === 'admin';
    expect(mfaRequired(role, 'aal1', true)).toBe(admin);
    expect(mfaRequired(role, null, true)).toBe(admin);
    expect(mfaRequired(role, 'aal2', true)).toBe(false);
  });
});
