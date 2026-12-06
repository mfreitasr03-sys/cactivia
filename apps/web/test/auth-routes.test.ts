import { NextRequest } from 'next/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestEnv } from './setup-env';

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
    return { data: {}, error: null as null | Error };
  }),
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
beforeEach(() => vi.clearAllMocks());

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
  });

  it('confirmação: grava sessão e redireciona só para caminho interno', async () => {
    const { GET } = await import('../app/auth/confirm/route');
    const ok = await GET(
      new NextRequest(`${ORIGIN}/auth/confirm?token_hash=h&type=email&next=/painel`),
    );
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe(`${ORIGIN}/painel`);
    expect(ok.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    const evil = await GET(
      new NextRequest(`${ORIGIN}/auth/confirm?token_hash=h&type=email&next=//evil.test`),
    );
    expect(evil.headers.get('location')).toBe(`${ORIGIN}/`);
  });

  it('confirmação: tipo não permitido ou link inválido → 400', async () => {
    const { GET } = await import('../app/auth/confirm/route');
    expect(
      (await GET(new NextRequest(`${ORIGIN}/auth/confirm?token_hash=h&type=recovery`))).status,
    ).toBe(400);
    expect(auth.verifyOtp).not.toHaveBeenCalled();
    auth.verifyOtp.mockResolvedValueOnce({ data: {}, error: new Error('expired') });
    expect(
      (await GET(new NextRequest(`${ORIGIN}/auth/confirm?token_hash=h&type=email`))).status,
    ).toBe(400);
  });

  it('logout: encerra só a sessão atual e limpa o cookie', async () => {
    const { POST } = await import('../app/auth/logout/route');
    const res = await POST(post('/auth/logout', {}));
    expect(res.status).toBe(200);
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(res.headers.get('set-cookie')).toMatch(/sb-t-auth-token=;.*Max-Age=0/i);
  });
});
