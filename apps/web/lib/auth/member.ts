import { withMember, type Database, type MemberRole } from '@retorna/db';
import { AuthError } from './errors';
import type { SessionUser } from './session';

/** Política de MFA: owner/admin precisam de sessão aal2 quando a exigência está ativa. */
export function mfaRequired(role: MemberRole, aal: SessionUser['aal'], requireMfa: boolean) {
  return requireMfa && (role === 'owner' || role === 'admin') && aal !== 'aal2';
}

/**
 * Pré-verificação de acesso à organização: membership e organização ativas
 * (withMember, com o usuário da sessão verificada) e política de MFA.
 * Não substitui a verificação que cada serviço repete na própria transação.
 */
export async function requireMember(
  db: Database,
  user: SessionUser,
  organizationId: string,
  policy: { requireMfaForAdmins: boolean },
): Promise<MemberRole> {
  const role = await withMember(db, { organizationId, userId: user.id }, async (_tx, m) => m.role);
  if (mfaRequired(role, user.aal, policy.requireMfaForAdmins)) throw new AuthError('mfa_required');
  return role;
}
