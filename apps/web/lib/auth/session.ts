import type { AuthenticatedUser } from '@retorna/core/tenancy';
import type { AuthClient } from '../supabase/server';
import { AuthError } from './errors';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface SessionUser extends AuthenticatedUser {
  /** Nível de autenticação da sessão (aal2 = MFA verificado). */
  aal: 'aal1' | 'aal2' | null;
  /** Só conhecido quando revalidado com getUser(). */
  emailConfirmed: boolean | null;
  /**
   * Instante da autenticação mais recente (claim `amr` do JWT verificado).
   * Null quando o provedor não informa — operações sensíveis falham fechado.
   */
  authenticatedAt: Date | null;
  /** Fator verificado existe e a sessão ainda não fez step-up (aal1). */
  stepUpRequired: boolean;
}

export interface RequireUserOptions {
  /** Confirma a sessão no servidor de Auth (getUser). Obrigatório em alterações. */
  revalidate?: boolean;
  /** Exige e-mail confirmado (implica revalidate). */
  requireConfirmedEmail?: boolean;
  /**
   * Permite sessão aal1 com fator verificado (step-up pendente). Só a tela
   * Conta e as rotas de MFA: todo o resto (página/API de organização,
   * inclusive sessão nascida de magic link) exige aal2 de quem tem fator.
   */
  allowMfaStepUp?: boolean;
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
  const stepUpRequired = aal === 'aal2' ? false : await stepUpPending(supabase);
  if (stepUpRequired && !opts.allowMfaStepUp) throw new AuthError('mfa_required');
  return {
    id: claims.sub,
    email: email.toLowerCase(),
    aal,
    emailConfirmed,
    authenticatedAt: authenticatedAtFromClaims(claims),
    stepUpRequired,
  };
}

/**
 * Existe fator verificado e a sessão não é aal2? `nextLevel` do Supabase
 * Auth responde. Erro/sem dados falha fechado (mfa_required): sem prova de
 * que não há fator, sessão aal1 não acessa organização.
 */
async function stepUpPending(supabase: AuthClient): Promise<boolean> {
  const { data, error } = await supabase.auth.mfa
    .getAuthenticatorAssuranceLevel()
    .catch(() => ({ data: null, error: new Error('mfa unavailable') }));
  if (error || !data) throw new AuthError('mfa_required');
  return data.nextLevel === 'aal2';
}

export const RECENT_AUTH_MAX_MS = 10 * 60_000;

/**
 * Autenticação recente (claim `amr` ≤ 10 min, tolerância de relógio de
 * 60 s) para ações sensíveis da conta: cadastrar fator novo, confirmar
 * cadastro novo e remover fator. Sem carimbo, falha fechado.
 */
export function assertRecentAuthentication(user: SessionUser, nowMs: number = Date.now()): void {
  const ageMs = user.authenticatedAt ? nowMs - user.authenticatedAt.getTime() : null;
  if (ageMs === null || ageMs < -60_000 || ageMs > RECENT_AUTH_MAX_MS) {
    throw new AuthError('reauth_required');
  }
}

/**
 * `amr` (Authentication Methods References): lista de métodos com o instante
 * de cada um (segundos desde epoch). O mais recente é a última autenticação
 * de verdade — diferente de `iat`, que renova a cada refresh do token.
 */
export function authenticatedAtFromClaims(claims: Record<string, unknown>): Date | null {
  const amr = claims['amr'];
  if (!Array.isArray(amr)) return null;
  let latest: number | null = null;
  for (const entry of amr) {
    const ts = (entry as { timestamp?: unknown } | null)?.timestamp;
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      latest = latest === null ? ts : Math.max(latest, ts);
    }
  }
  return latest === null ? null : new Date(latest * 1000);
}
