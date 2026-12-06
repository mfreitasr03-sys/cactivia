import { createServerClient } from '@supabase/ssr';
import type { NextRequest, NextResponse } from 'next/server';
import { getEnv } from '../env';
import { hardenCookieOptions, NO_STORE, type PendingCookie } from './cookies';

/**
 * Cliente Supabase Auth de um handler: lê os cookies da requisição e acumula os
 * cookies a gravar (login, renovação, logout) para aplicar na resposta.
 * Um cliente por requisição.
 */
export function createAuthClient(request: NextRequest) {
  const env = getEnv();
  const pending: PendingCookie[] = [];
  const supabase = createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll: () => request.cookies.getAll().map(({ name, value }) => ({ name, value })),
      setAll: (cookies) => {
        pending.push(...cookies);
      },
    },
  });

  /** Aplica cookies endurecidos e Cache-Control: private, no-store. */
  function apply<R extends NextResponse>(response: R): R {
    for (const c of pending) {
      response.cookies.set(c.name, c.value, hardenCookieOptions(c.options, env.APP_BASE_URL));
    }
    response.headers.set('Cache-Control', NO_STORE);
    return response;
  }

  return { supabase, apply };
}

export type AuthClient = ReturnType<typeof createAuthClient>['supabase'];
