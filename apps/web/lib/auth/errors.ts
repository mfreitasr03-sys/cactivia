export type AuthErrorCode =
  'unauthenticated' | 'email_not_confirmed' | 'mfa_required' | 'reauth_required';

/** Falha de autenticação (quem é) — separada das falhas de autorização (o que pode). */
export class AuthError extends Error {
  constructor(public readonly code: AuthErrorCode) {
    super(`auth: ${code}`);
    this.name = 'AuthError';
  }
}
