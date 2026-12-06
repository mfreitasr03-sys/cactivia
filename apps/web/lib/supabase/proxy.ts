import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { getEnv } from '../env';
import { hardenCookieOptions, NO_STORE, type PendingCookie } from './cookies';

/** Páginas com conteúdo por usuário/organização: nunca em cache compartilhado. */
export function isPrivatePage(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname === '/organizacoes' ||
    pathname === '/conta' ||
    pathname === '/convite' ||
    pathname.startsWith('/o/')
  );
}

/**
 * Renova a sessão na entrada de cada requisição (Next.js 16 `proxy.ts`).
 * getClaims() verifica o token e, se expirado, renova com o refresh token; os
 * cookies novos vão para a requisição (handlers seguintes já os leem) e para a
 * resposta (navegador). Não decide acesso: isso é feito nos handlers.
 */
export async function updateSession(request: NextRequest): Promise<NextResponse> {
  const env = getEnv();
  let pending: PendingCookie[] = [];
  const supabase = createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll: () => request.cookies.getAll().map(({ name, value }) => ({ name, value })),
      setAll: (cookies) => {
        pending = cookies;
        for (const c of cookies) request.cookies.set(c.name, c.value);
      },
    },
  });

  await supabase.auth.getClaims();

  const response = NextResponse.next({ request });
  for (const c of pending) {
    response.cookies.set(c.name, c.value, hardenCookieOptions(c.options, env.APP_BASE_URL));
  }
  if (pending.length > 0 || isPrivatePage(request.nextUrl.pathname)) {
    response.headers.set('Cache-Control', NO_STORE);
  }
  return response;
}
