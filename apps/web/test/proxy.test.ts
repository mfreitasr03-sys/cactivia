import { NextRequest } from 'next/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { useTestEnv } from './setup-env';

// Simula a biblioteca: getClaims "renova" e grava cookies com atributos fracos.
vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _u: string,
    _k: string,
    opts: { cookies: { setAll: (c: unknown[], h: object) => void } },
  ) => ({
    auth: {
      getClaims: async () => {
        opts.cookies.setAll(
          [
            {
              name: 'sb-x-auth-token',
              value: 'novo',
              options: { httpOnly: false, sameSite: 'none', path: '/' },
            },
          ],
          {},
        );
        return { data: null, error: null };
      },
    },
  }),
}));

beforeAll(() => useTestEnv());

describe('proxy de renovação', () => {
  it('propaga cookies renovados à requisição e à resposta, endurecidos e sem cache', async () => {
    const { updateSession } = await import('../lib/supabase/proxy');
    const request = new NextRequest('http://127.0.0.1:3000/api/me', {
      headers: { cookie: 'sb-x-auth-token=antigo' },
    });
    const res = await updateSession(request);
    expect(request.cookies.get('sb-x-auth-token')?.value).toBe('novo');
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/sb-x-auth-token=novo/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=lax/i);
    expect(setCookie).not.toMatch(/Secure/i);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('páginas privadas', () => {
  it('conteúdo por usuário/organização nunca em cache compartilhado', async () => {
    const { isPrivatePage } = await import('../lib/supabase/proxy');
    for (const p of ['/', '/organizacoes', '/conta', '/convite', '/o/x', '/o/x/membros']) {
      expect(isPrivatePage(p)).toBe(true);
    }
    for (const p of ['/entrar', '/cadastro', '/api/health']) expect(isPrivatePage(p)).toBe(false);
  });
});
