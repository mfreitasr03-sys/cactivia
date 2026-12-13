/**
 * Sinais de interesse da resposta do lead (fase WhatsApp).
 *
 * Classificação determinística e conservadora: só sinal claro vira
 * interesse; ambiguidade é `unknown` e pausa a cadência para revisão
 * humana — nunca inferência otimista. Opt-out tem precedência sobre tudo.
 */

export type InterestSignal = 'interested' | 'not_interested' | 'opted_out' | 'unknown';

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const OPT_OUT = [
  'parar',
  'pare',
  'sair',
  'cancelar',
  'descadastrar',
  'remover',
  'nao quero receber',
  'nao me mande',
  'nao envie',
  'parem',
  'para de mandar',
  'pare de mandar',
  'nao manda',
  'nao mandem',
  'bloquear',
];

const NOT_INTERESTED = [
  'nao tenho interesse',
  'perdi o interesse',
  'nao quero mais',
  'sem interesse',
  'nao quero',
  'nao preciso',
  'ja resolvi',
  'ja comprei',
  'nao e o momento',
  'agora nao',
];

const INTERESTED = [
  'tenho interesse',
  'quero saber',
  'quero sim',
  'pode mandar',
  'pode enviar',
  'me manda',
  'me envia',
  'me liga',
  'pode ligar',
  'quanto custa',
  'qual o preco',
  'qual o valor',
  'como funciona',
  'vamos conversar',
  'quero receber',
  'pode sim',
  'sim quero',
  'sim pode',
];
/**
 * Palavra solta ('sim', 'quero', 'interesse') NÃO é interesse: aparece em
 * 'quero que parem', 'perdi o interesse', 'sim, mas...'. Sinal fraco vira
 * `unknown` e pausa para revisão humana — nunca inferência otimista.
 */

export function classifyInterestSignal(rawText: string): InterestSignal {
  const text = normalize(rawText);
  if (!text) return 'unknown';
  const words = new Set(text.split(' '));
  const has = (phrase: string) =>
    phrase.includes(' ') ? text.includes(phrase) : words.has(phrase);
  if (OPT_OUT.some(has)) return 'opted_out';
  if (NOT_INTERESTED.some(has)) return 'not_interested';
  if (text === 'nao') return 'not_interested';
  if (INTERESTED.some(has)) return 'interested';
  return 'unknown';
}

/** Cadência da abordagem: no máximo 3 mensagens por lead (regra de Marlon). */
export const WHATSAPP_CADENCE_MAX_STEPS = 3;

export type SendGateBlock =
  | 'sending_disabled'
  | 'provider_not_configured'
  | 'cadence_exhausted'
  | 'approach_terminal'
  | 'reply_received'
  | 'eligibility_not_granted';

export interface SendGateInput {
  sendingEnabled: boolean;
  providerConfigured: boolean;
  approachStatus: string;
  cadenceStep: number;
  hasInboundReply: boolean;
  /** Resultado da revalidação de elegibilidade no instante do envio. */
  eligibilityResult: string | null;
}

/**
 * Portão de envio (puro): qualquer incerteza bloqueia. A elegibilidade é
 * revalidada imediatamente antes de cada mensagem — a foto da lista
 * priorizada nunca autoriza envio.
 */
export function decideWhatsAppSendGate(
  input: SendGateInput,
): { allowed: true } | { allowed: false; block: SendGateBlock } {
  if (!input.sendingEnabled) return { allowed: false, block: 'sending_disabled' };
  if (!input.providerConfigured) return { allowed: false, block: 'provider_not_configured' };
  if (
    ['handoff_ready', 'handed_off', 'not_interested', 'opted_out', 'sending'].includes(
      input.approachStatus,
    )
  ) {
    return { allowed: false, block: 'approach_terminal' };
  }
  if (input.hasInboundReply) return { allowed: false, block: 'reply_received' };
  if (input.cadenceStep >= WHATSAPP_CADENCE_MAX_STEPS) {
    return { allowed: false, block: 'cadence_exhausted' };
  }
  if (input.eligibilityResult !== 'eligible') {
    return { allowed: false, block: 'eligibility_not_granted' };
  }
  return { allowed: true };
}
