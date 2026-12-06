import type { AuthenticatedUser } from '@retorna/core/tenancy';
import type { AuthClient } from '../supabase/server';
import { AuthError } from './errors';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface SessionUser extends AuthenticatedUser {
  /** Nível de autenticação da sessão (aal2 = MFA verificado). */
  aal: 'aal1' | 'aal2' | null;
  /** Só conhecido quando revalidado com getUser(). */
  emailConfirmed: boolean | null;
}

export interface RequireUserOptions {
  /** Confirma a sessão no servidor de Auth (getUser). Obrigatório em alterações. */
  revalidate?: boolean;
  /** Exige e-mail confirmado (implica revalidate). */
  requireConfirmedEmail?: boolean;
}

/**
 * Identidade da requisição, derivada SOMENTE da sessão verificada pelo Supabase
 * Auth: getClaims() valida assinatura e expiração; getUser() confirma no servidor
 * (sessão encerrada, usuário bloqueado ou excluído falham). getSession() não é
 * usado no servidor (regra de lint).
 */
export async function requireUser(
  supabase: AuthClient,
  opts: RequireUserOptions = {},
): Promise<SessionUser> {
  const revalidate = opts.revalidate || opts.requireConfirmedEmail;
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (error || !claims || typeof claims.sub !== 'string' || !UUID.test(claims.sub)) {
    throw new AuthError('unauthenticated');
  }
  if (claims.is_anonymous === true) throw new AuthError('unauthenticated');

  let email = typeof claims.email === 'string' ? claims.email : '';
  let emailConfirmed: boolean | null = null;
  if (revalidate) {
    const { data: u, error: userError } = await supabase.auth.getUser();
    if (userError || !u?.user || u.user.id !== claims.sub) throw new AuthError('unauthenticated');
    email = u.user.email ?? '';
    emailConfirmed = Boolean(u.user.email_confirmed_at);
  }
  if (!email) throw new AuthError('unauthenticated');
  if (opts.requireConfirmedEmail && !emailConfirmed) throw new AuthError('email_not_confirmed');

  const aal = claims.aal === 'aal2' ? 'aal2' : claims.aal === 'aal1' ? 'aal1' : null;
  return { id: claims.sub, email: email.toLowerCase(), aal, emailConfirmed };
}
