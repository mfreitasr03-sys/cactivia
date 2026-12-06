import type { CookieOptions } from '@supabase/ssr';

export interface PendingCookie {
  name: string;
  value: string;
  options: CookieOptions;
}

/**
 * Atributos obrigatórios dos cookies de sessão, aplicados por cima do que a
 * biblioteca enviar: httpOnly (não há cliente no navegador), SameSite=Lax,
 * Secure quando a aplicação é servida por https (obrigatório em produção).
 */
export function hardenCookieOptions(options: CookieOptions, appBaseUrl: string): CookieOptions {
  return {
    ...options,
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: new URL(appBaseUrl).protocol === 'https:',
  };
}

export const NO_STORE = 'private, no-store';
