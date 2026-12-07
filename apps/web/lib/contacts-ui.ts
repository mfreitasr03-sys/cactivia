/**
 * Apresentação de contatos (PR 2.6c): mascaramento de canais para a lista e
 * derivação dos estados de permissão a partir da cauda da cadeia (§10.3).
 * Presença de canal nunca é autorização: sem registro de permissão, o estado
 * é "sem evidência".
 */

export function maskEmail(value: string): string {
  const at = value.indexOf('@');
  if (at <= 0) return '•••';
  return `${value.slice(0, 1)}•••${value.slice(at)}`;
}

export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 4) return '•••';
  return `••• ${digits.slice(-4)}`;
}

export function maskChannelValue(channel: string, value: string): string {
  return channel === 'email' ? maskEmail(value) : maskPhone(value);
}

export type PermissionDisplayState =
  'no_channel' | 'no_evidence' | 'granted' | 'revoked' | 'expired';

export const PERMISSION_STATE_LABELS: Record<PermissionDisplayState, string> = {
  no_channel: 'Sem canal',
  no_evidence: 'Sem evidência de autorização',
  granted: 'Permissão vigente',
  revoked: 'Permissão revogada',
  expired: 'Permissão expirada',
};

/** Estado de UMA cauda da cadeia: revogada > expirada > vigente. */
export function tailDisplayState(
  tail: { status: string; expiresAt: string | null },
  now: Date,
): 'granted' | 'revoked' | 'expired' {
  if (tail.status === 'revoked') return 'revoked';
  if (tail.expiresAt && new Date(tail.expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'granted';
}

/**
 * Estado resumido do contato: qualquer vigente vence; depois expirada;
 * depois revogada; havendo canal sem nenhuma cauda, "sem evidência"; sem
 * nenhum canal, "sem canal".
 */
export function summarizePermission(
  channelCount: number,
  tails: { status: string; expiresAt: string | null }[],
  now: Date,
): PermissionDisplayState {
  if (channelCount === 0) return 'no_channel';
  if (tails.length === 0) return 'no_evidence';
  const states = tails.map((t) => tailDisplayState(t, now));
  if (states.includes('granted')) return 'granted';
  if (states.includes('expired')) return 'expired';
  return 'revoked';
}

/** Elegibilidade (Etapa 2.7b): rótulos de negócio, sem códigos internos. */
export const ELIGIBILITY_RESULT_LABELS: Record<string, string> = {
  eligible: 'Pode ser abordado',
  ineligible: 'Não pode ser abordado',
  blocked: 'Bloqueado',
  unknown: 'Não foi possível verificar',
};

export const ELIGIBILITY_REASON_LABELS: Record<string, string> = {
  permission_granted: 'permissão vigente e nenhuma supressão aplicável',
  no_channel: 'destino não encontrado nesta organização',
  no_evidence: 'sem evidência de autorização para esta finalidade',
  permission_expired: 'a permissão registrada está expirada',
  permission_revoked: 'a permissão foi revogada',
  suppressed: 'existe uma supressão vigente para este destino e finalidade',
  keyring_unavailable: 'verificação de supressão indisponível no momento',
  key_version_unavailable: 'existe supressão registrada com chave antiga indisponível',
  evaluation_failed: 'falha técnica durante a verificação',
  inconsistent_data: 'dados inconsistentes encontrados na verificação',
};
