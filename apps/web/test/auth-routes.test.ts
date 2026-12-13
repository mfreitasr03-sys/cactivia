import { NextRequest } from 'next/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestEnv } from './setup-env';
import { resetRateLimitForTests } from '../lib/rate-limit';

type SetAll = (c: { name: string; value: string; options: object }[], h: object) => void;
const calls: string[] = [];
let setAll: SetAll;
const auth = {
  signUp: vi.fn(async () => ({ data: {}, error: null as null | { code: string } })),
  signInWithPassword: vi.fn(async () => {
    setAll([{ name: 'sb-t-auth-token', value: 'sessao', options: { maxAge: 100 } }], {});
    return { data: { user: { id: 'u' } }, error: null as null | Error };
  }),
  signInWithOtp: vi.fn(async () => ({ data: {}, error: new Error('rate limit') })),
  verifyOtp: vi.fn(async () => {
    setAll([{ name: 'sb-t-auth-token', value: 'sessao', options: {} }], {});
    return {
      data: {
        user: { email_confirmed_at: '2020-01-01T00:00:00Z', created_at: '2019-01-01T00:00:00Z' },
      },
      error: null as null | Error,
    };
  }),
  updateUser: vi.fn(async () => ({ data: {}, error: null as null | Error })),
  mfa: {
    getAuthenticatorAssuranceLevel: vi.fn(async () => ({
      data: { currentLevel: 'aal1', nextLevel: 'aal1' },
      error: null as null | Error,
    })),
    listFactors: vi.fn(async () => ({ data: { totp: [] }, error: null as null | Error })),
  },
  signOut: vi.fn(async () => {
    setAll([{ name: 'sb-t-auth-token', value: '', options: { maxAge: 0 } }], {});
    return { error: null };
  }),
};
vi.mock('@supabase/ssr', () => ({
  createServerClient: (_u: string, _k: string, opts: { cookies: { setAll: SetAll } }) => {
    setAll = opts.cookies.setAll;
    calls.push('client');
    return { auth };
  },
}));

beforeAll(() => useTestEnv());
beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitForTests();
});

const ORIGIN = 'http://127.0.0.1:3000';
const post = (path: string, body: unknown, origin: string | null = ORIGIN) =>
  new NextRequest(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
const creds = { email: 'A@x.test', password: 'senha-forte-123' };

describe('rotas de autenticação', () => {
  it('login: cookies de sessão endurecidos e no-store', async () => {
    const { POST } = await import('../app/auth/login/route');
    const res = await POST(post('/auth/login', creds));
    expect(res.status).toBe(200);
    expect(auth.signInWithPassword).toHaveBeenCalledWith({
      email: 'a@x.test',
      password: creds.password,
    });
    const c = res.headers.get('set-cookie') ?? '';
    expect(c).toMatch(/sb-t-auth-token=sessao/);
    expect(c).toMatch(/HttpOnly/i);
    expect(c).toMatch(/SameSite=lax/i);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('login sem conseguir confirmar MFA falha fechado: 503 e sessão encerrada', async () => {
    auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValueOnce({
      data: null as never,
      error: new Error('mfa down'),
    });
    const { POST } = await import('../app/auth/login/route');
    const res = await POST(post('/auth/login', creds));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'mfa_unavailable' });
    expect(auth.signOut).toHaveBeenCalled();
  });

  it('login com falha: erro genérico, sem cookie', async () => {
    auth.signInWithPassword.mockResolvedValueOnce({
      data: { user: null as never },
      error: new Error('Email not confirmed'),
    });
    const { POST } = await import('../app/auth/login/route');
    const res = await POST(post('/auth/login', creds));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'invalid_credentials' });
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('sem Origin ou com Origin externa: 403 e o Supabase não é chamado', async () => {
    const { POST } = await import('../app/auth/login/route');
    for (const origin of [null, 'https://evil.test']) {
      const res = await POST(post('/auth/login', creds, origin));
      expect(res.status).toBe(403);
    }
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
  });

  it('senha curta e corpo inválido: 400', async () => {
    const { POST } = await import('../app/auth/signup/route');
    expect(
      (await POST(post('/auth/signup', { email: 'a@x.test', password: 'curta' }))).status,
    ).toBe(400);
    expect((await POST(post('/auth/signup', ['x']))).status).toBe(400);
    expect(auth.signUp).not.toHaveBeenCalled();
  });

  it('cadastro: resposta igual para conta nova ou existente', async () => {
    const { POST } = await import('../app/auth/signup/route');
    const res = await POST(post('/auth/signup', creds));
    expect(res.status).toBe(202);
    expect(auth.signUp).toHaveBeenCalledWith(
      expect.objectContaining({ options: { emailRedirectTo: `${ORIGIN}/auth/confirm` } }),
    );
  });

  it('magic link: resposta sempre igual, mesmo com erro do provedor', async () => {
    const { POST } = await import('../app/auth/magic-link/route');
    const res = await POST(post('/auth/magic-link', { email: 'a@x.test' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'link_sent' });
    expect(auth.signInWithOtp).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ shouldCreateUser: true }),
      }),
    );
  });

  const confirmPost = (fields: Record<string, string>, origin: string | null = ORIGIN) =>
    new NextRequest(`${ORIGIN}/auth/confirm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(origin ? { origin } : {}),
      },
      body: new URLSearchParams(fields).toString(),
    });

  it('confirmação: GET não autentica, mostra intersticial com POST', async () => {
    const { GET } = await import('../app/auth/confirm/route');
    const res = await GET(
      new NextRequest(`${ORIGIN}/auth/confirm?token_hash=h&type=email&flow=signup&next=/painel`),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Confirmar e entrar');
    expect(html).toContain('name="token_hash" value="h"');
    expect(auth.verifyOtp).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('confirmação: POST grava sessão e redireciona só para caminho interno', async () => {
    const { POST } = await import('../app/auth/confirm/route');
    const ok = await POST(
      confirmPost({ token_hash: 'h', type: 'email', flow: 'signup', next: '/painel' }),
    );
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe(`${ORIGIN}/painel`);
    expect(ok.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    const evil = await POST(
      confirmPost({ token_hash: 'h', type: 'email', flow: 'signup', next: '//evil.test' }),
    );
    expect(evil.headers.get('location')).toBe(`${ORIGIN}/`);
    // Sem Origin: 403, token não é consumido.
    const noOrigin = await POST(
      confirmPost({ token_hash: 'h', type: 'email', flow: 'signup' }, null),
    );
    expect(noOrigin.status).toBe(403);
  });

  it('confirmação: tipo fora dos fluxos existentes → 400 sem consumir token', async () => {
    const { GET, POST } = await import('../app/auth/confirm/route');
    for (const type of ['signup', 'magiclink', 'recovery', 'invite', 'email_change']) {
      expect(
        (await GET(new NextRequest(`${ORIGIN}/auth/confirm?token_hash=h&type=${type}&flow=signup`)))
          .status,
      ).toBe(400);
      expect((await POST(confirmPost({ token_hash: 'h', type, flow: 'signup' }))).status).toBe(400);
    }
    // flow desconhecido é recusado; sem flow é link legado (teste próprio).
    expect(
      (await POST(confirmPost({ token_hash: 'h', type: 'email', flow: 'recovery' }))).status,
    ).toBe(400);
    expect(auth.verifyOtp).not.toHaveBeenCalled();
    auth.verifyOtp.mockResolvedValueOnce({
      data: { user: null as never },
      error: new Error('expired'),
    });
    expect(
      (await POST(confirmPost({ token_hash: 'h', type: 'email', flow: 'signup' }))).status,
    ).toBe(400);
  });

  it('pré-sequestro: magic link que confirma conta antiga invalida a senha anterior', async () => {
    const { POST } = await import('../app/auth/confirm/route');
    auth.verifyOtp.mockResolvedValueOnce({
      data: {
        user: {
          email_confirmed_at: new Date().toISOString(),
          created_at: new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString(),
        },
      },
      error: null,
    });
    const res = await POST(confirmPost({ token_hash: 'h', type: 'email', flow: 'magiclink' }));
    expect(res.status).toBe(303);
    expect(auth.updateUser).toHaveBeenCalledWith(
      expect.objectContaining({ password: expect.any(String) }),
    );
    const sent = (auth.updateUser.mock.calls as unknown as [{ password: string }][])[0]![0]
      .password;
    expect(sent.length).toBeGreaterThanOrEqual(32);
  });

  it('cadastro recente confirmado por magic link não perde a senha do dono', async () => {
    const { POST } = await import('../app/auth/confirm/route');
    auth.verifyOtp.mockResolvedValueOnce({
      data: {
        user: {
          email_confirmed_at: new Date().toISOString(),
          created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        },
      },
      error: null,
    });
    const res = await POST(confirmPost({ token_hash: 'h', type: 'email', flow: 'magiclink' }));
    expect(res.status).toBe(303);
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it('link legado sem flow: intersticial e POST como magiclink fail-safe', async () => {
    const { GET, POST } = await import('../app/auth/confirm/route');
    const page = await GET(new NextRequest(`${ORIGIN}/auth/confirm?token_hash=h&type=email`));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="flow" value="magiclink"');
    // POST legado de conta antiga também invalida a senha pré-sequestro.
    auth.verifyOtp.mockResolvedValueOnce({
      data: {
        user: {
          email_confirmed_at: new Date().toISOString(),
          created_at: new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString(),
        },
      },
      error: null,
    });
    const res = await POST(confirmPost({ token_hash: 'h', type: 'email' }));
    expect(res.status).toBe(303);
    expect(auth.updateUser).toHaveBeenCalledWith(
      expect.objectContaining({ password: expect.any(String) }),
    );
  });

  it('magic link de conta já confirmada não mexe na senha', async () => {
    const { POST } = await import('../app/auth/confirm/route');
    const res = await POST(confirmPost({ token_hash: 'h', type: 'email', flow: 'magiclink' }));
    expect(res.status).toBe(303);
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it('rate limit próprio: login repetido → 429 com Retry-After, sem chamar o Supabase', async () => {
    const { POST } = await import('../app/auth/login/route');
    for (let i = 0; i < 10; i++) {
      expect((await POST(post('/auth/login', creds))).status).toBe(200);
    }
    const blocked = await POST(post('/auth/login', creds));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: 'rate_limited' });
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(auth.signInWithPassword).toHaveBeenCalledTimes(10);
  });

  it('rate limit próprio: magic link repetido → 429', async () => {
    const { POST } = await import('../app/auth/magic-link/route');
    for (let i = 0; i < 5; i++) {
      expect((await POST(post('/auth/magic-link', { email: 'a@x.test' }))).status).toBe(202);
    }
    expect((await POST(post('/auth/magic-link', { email: 'a@x.test' }))).status).toBe(429);
    expect(auth.signInWithOtp).toHaveBeenCalledTimes(5);
  });

  it('logout: encerra só a sessão atual e limpa o cookie', async () => {
    const { POST } = await import('../app/auth/logout/route');
    const res = await POST(post('/auth/logout', {}));
    expect(res.status).toBe(200);
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(res.headers.get('set-cookie')).toMatch(/sb-t-auth-token=;.*Max-Age=0/i);
  });
});
