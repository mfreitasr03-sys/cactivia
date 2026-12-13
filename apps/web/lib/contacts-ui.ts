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

/**
 * Apresentação modelo conversa (F2): iniciais do avatar, data amigável e
 * traduções de códigos conhecidos. Código desconhecido é exibido como veio —
 * nunca inventar tradução nem conteúdo.
 */

/** Iniciais para o avatar circular; sem nome utilizável, null (símbolo neutro). */
export function contactInitials(fullName: string | null): string | null {
  const words = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const first = words[0]!.charAt(0).toUpperCase();
  if (words.length === 1) return first;
  return first + words[words.length - 1]!.charAt(0).toUpperCase();
}

export { friendlyDate } from './dates-ui';

export const UNIVERSE_LABELS: Record<string, string> = {
  customer: 'Cliente',
  lead: 'Lead',
};

export const CHANNEL_LABELS: Record<string, string> = {
  email: 'E-mail',
  whatsapp: 'WhatsApp',
  phone: 'Telefone',
};

export const PURPOSE_LABELS: Record<string, string> = {
  commercial_reactivation: 'Reativação comercial',
  service_followup: 'Acompanhamento de serviço',
};

export const LEGAL_BASIS_LABELS: Record<string, string> = {
  consent: 'Consentimento',
  legitimate_interest: 'Legítimo interesse',
  contract: 'Contrato',
};

export const PERMISSION_SOURCE_LABELS: Record<string, string> = {
  csv_import: 'Importação',
  crm_sync: 'Sincronização de CRM',
  whatsapp_inbound: 'WhatsApp recebido',
  web_form: 'Formulário web',
  manual: 'Registro manual',
};

export const TIMELINE_TYPE_LABELS: Record<string, string> = {
  call: 'Ligação',
  email: 'E-mail',
  message: 'Mensagem',
  meeting: 'Reunião',
  proposal: 'Proposta',
  note: 'Anotação',
  stage_change: 'Mudança de etapa',
  purchase: 'Compra',
  other: 'Outro',
};

export const DIRECTION_LABELS: Record<string, string> = {
  inbound: 'Recebida',
  outbound: 'Enviada',
};

/**
 * Parâmetro de busca da URL (`searchParams` do Next): aceita só string —
 * parâmetro repetido (`?q=a&q=b`) chega como array e vira ausente, nunca
 * erro. Devolve o texto sem espaços das pontas, ou `undefined` se vazio.
 */
export function normalizeSearchParam(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
}

/** Rótulo traduzido quando conhecido; o código original quando não. */
export function labelOrRaw(labels: Record<string, string>, code: string): string {
  return labels[code] ?? code;
}

export const ELIGIBILITY_REASON_LABELS: Record<string, string> = {
  permission_granted: 'permissão vigente e nenhuma supressão aplicável',
  no_channel: 'destino não encontrado nesta organização',
  channel_invalid: 'o canal registrado é inválido para abordagem',
  permission_not_yet_valid: 'a evidência de autorização tem data futura',
  no_evidence: 'sem evidência de autorização para esta finalidade',
  permission_expired: 'a permissão registrada está expirada',
  permission_revoked: 'a permissão foi revogada',
  suppressed: 'existe uma supressão vigente para este destino e finalidade',
  keyring_unavailable: 'verificação de supressão indisponível no momento',
  key_version_unavailable: 'existe supressão registrada com chave antiga indisponível',
  evaluation_failed: 'falha técnica durante a verificação',
  inconsistent_data: 'dados inconsistentes encontrados na verificação',
};

/**
 * URL da lista de contatos com filtro/busca/página explícitos. `universe`
 * ausente significa "Todos" de verdade: nenhum parâmetro de filtro é
 * carregado (regressão do chip "Todos", que herdava o filtro atual por
 * um parâmetro padrão da função que montava a URL).
 */
export function contactsHref(
  base: string,
  opts: { page?: number; universe?: string; query?: string },
): string {
  const qs = new URLSearchParams();
  if (opts.page && opts.page > 1) qs.set('page', String(opts.page));
  if (opts.universe) qs.set('universe', opts.universe);
  if (opts.query) qs.set('q', opts.query);
  const suffix = qs.toString();
  return suffix ? `${base}?${suffix}` : base;
}

export const DEAL_STATUS_LABELS: Record<string, string> = {
  open: 'Em aberto',
  won: 'Ganho',
  lost: 'Perdido',
};

/** Valor do negócio em pt-BR: "R$ 12.900,00". Sem moeda válida, mostra como veio. */
export function formatMoney(amount: string, currency: string | null): string {
  const value = Number(amount);
  if (!Number.isFinite(value)) return currency ? `${amount} ${currency}` : amount;
  if (currency && /^[A-Z]{3}$/.test(currency)) {
    try {
      return new Intl.NumberFormat('pt-BR', {
        style: 'currency',
        currency,
      }).format(value);
    } catch {
      // moeda desconhecida do Intl: cai para o formato simples abaixo
    }
  }
  const formatted = value.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${formatted} ${currency}` : formatted;
}
