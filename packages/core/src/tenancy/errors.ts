export type TenancyErrorCode =
  | 'invalid_input'
  | 'forbidden'
  | 'org_creation_not_allowed'
  | 'member_not_found'
  | 'already_member'
  | 'last_owner'
  | 'invitation_invalid'
  | 'invitation_expired'
  | 'invitation_used'
  | 'invitation_revoked'
  | 'invitation_email_mismatch'
  | 'concurrent_modification';

/** Erro de domínio da tenancy. A mensagem não contém tokens nem dados pessoais. */
export class TenancyError extends Error {
  constructor(public readonly code: TenancyErrorCode) {
    super(`tenancy: ${code}`);
    this.name = 'TenancyError';
  }
}

function pgCode(e: unknown): string | undefined {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.cause?.code ?? err?.code;
}

/**
 * Converte conflitos de concorrência do Postgres em erros de domínio:
 * deadlock (40P01) → `concurrent_modification` (operação pode ser repetida);
 * violação de unicidade (23505) em memberships → `already_member`.
 */
export async function mapDbConflicts<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    const code = pgCode(e);
    if (code === '40P01') throw new TenancyError('concurrent_modification');
    if (code === '23505') throw new TenancyError('already_member');
    throw e;
  }
}
