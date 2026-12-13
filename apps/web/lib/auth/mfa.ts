import type { AuthClient } from '../supabase/server';

/**
 * MFA TOTP (Pacote C): cadastro, verificação e remoção pelo Supabase Auth
 * da própria sessão — nenhum segredo TOTP é guardado por nós; o segredo
 * do enrollment só aparece uma vez, na resposta ao próprio usuário, para
 * cadastrar no autenticador. Sessão verificada (aal2) nasce do
 * challenge+verify; os cookies novos são aplicados pelo `handle`.
 */

export interface MfaFactorView {
  id: string;
  status: 'verified' | 'unverified';
  friendlyName: string | null;
  createdAt: string;
}

export interface MfaState {
  /** Nível atual da sessão. */
  aal: 'aal1' | 'aal2' | null;
  /** Próximo nível exigível: aal2 quando existe fator verificado. */
  nextLevel: 'aal1' | 'aal2' | null;
  factors: MfaFactorView[];
  /** Existe fator verificado e a sessão ainda é aal1 (step-up pendente). */
  stepUpRequired: boolean;
}

export class MfaError extends Error {
  constructor(
    readonly code: 'invalid_code' | 'factor_not_found' | 'already_enrolled' | 'mfa_unavailable',
  ) {
    super(code);
    this.name = 'MfaError';
  }
}

/** Código TOTP: 6 dígitos, espaços removidos. */
export function normalizeTotpCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\s/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

export async function getMfaState(supabase: AuthClient): Promise<MfaState> {
  const [{ data: aalData, error: aalError }, { data: factorData, error: factorError }] =
    await Promise.all([
      supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
      supabase.auth.mfa.listFactors(),
    ]);
  if (aalError || factorError || !factorData) throw new MfaError('mfa_unavailable');
  const factors: MfaFactorView[] = (factorData.totp ?? []).map((f) => ({
    id: f.id,
    status: f.status === 'verified' ? 'verified' : 'unverified',
    friendlyName: f.friendly_name ?? null,
    createdAt: f.created_at,
  }));
  const aal =
    aalData?.currentLevel === 'aal2' ? 'aal2' : aalData?.currentLevel === 'aal1' ? 'aal1' : null;
  const nextLevel =
    aalData?.nextLevel === 'aal2' ? 'aal2' : aalData?.nextLevel === 'aal1' ? 'aal1' : null;
  return {
    aal,
    nextLevel,
    factors,
    stepUpRequired: nextLevel === 'aal2' && aal !== 'aal2',
  };
}

/**
 * Inicia o cadastro TOTP. Fator não verificado anterior é removido antes
 * (cadastro abandonado não trava um novo); fator verificado existente
 * recusa — remover exige sessão aal2 (unenroll).
 */
export async function enrollMfa(supabase: AuthClient): Promise<{
  factorId: string;
  qrCode: string;
  secret: string;
}> {
  const state = await getMfaState(supabase);
  if (state.factors.some((f) => f.status === 'verified')) {
    throw new MfaError('already_enrolled');
  }
  for (const f of state.factors) {
    await supabase.auth.mfa.unenroll({ factorId: f.id });
  }
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    friendlyName: 'CactivIA',
  });
  if (error || !data || data.type !== 'totp') throw new MfaError('mfa_unavailable');
  return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret };
}

/** Challenge + verify: confirma o cadastro ou faz step-up da sessão. */
export async function verifyMfa(
  supabase: AuthClient,
  factorId: string,
  code: string,
): Promise<void> {
  const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({
    factorId,
  });
  if (challengeError || !challenge) throw new MfaError('factor_not_found');
  const { error } = await supabase.auth.mfa.verify({
    factorId,
    challengeId: challenge.id,
    code,
  });
  if (error) throw new MfaError('invalid_code');
}

/** Remove o fator. O Supabase exige sessão aal2 para fator verificado. */
export async function unenrollMfa(supabase: AuthClient, factorId: string): Promise<void> {
  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) throw new MfaError('mfa_unavailable');
}
