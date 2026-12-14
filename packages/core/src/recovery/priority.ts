import type { EligibilityDecision, EligibilityReason, EligibilityResult } from '../policy';

/**
 * Prioridade determinística e explicável.
 *
 * `priority@2` (nova direção do produto): sem valor de negócio, sem estágio
 * e sem recência de interação como sinal de frescor. A ordem vem de três
 * fatores declarados — completude do cadastro (nome/empresa/canais),
 * contexto de follow-ups (suficiência do snapshot) e tempo desde o último
 * follow-up (lead parado há mais tempo sobe). Listas já calculadas guardam
 * fatores/versão próprios e não mudam até o recálculo explícito: a transição
 * não quebra lista existente, e os rótulos antigos seguem legíveis na tela.
 * Fator sem dado vale o declarado na faixa, nunca estimado.
 */

export const PRIORITY_VERSION = 'priority@2';

export interface PriorityConfig {
  version: typeof PRIORITY_VERSION;
  caps: { completeness: number; context: number; followupAge: number };
  /** Faixas de dias desde o último follow-up: mais tempo parado, mais pontos. */
  followupAgeBands: { maxDays: number; points: number; code: string }[];
  /** Sem follow-up registrado: parado sem data — faixa intermediária declarada. */
  followupAbsentPoints: number;
}

export const PRIORITY_CONFIG_V2: PriorityConfig = {
  version: PRIORITY_VERSION,
  caps: { completeness: 35, context: 35, followupAge: 30 },
  followupAgeBands: [
    { maxDays: 7, points: 5, code: 'followup_0_7d' },
    { maxDays: 30, points: 12, code: 'followup_8_30d' },
    { maxDays: 90, points: 20, code: 'followup_31_90d' },
    { maxDays: 180, points: 26, code: 'followup_91_180d' },
    { maxDays: Number.POSITIVE_INFINITY, points: 30, code: 'followup_over_180d' },
  ],
  followupAbsentPoints: 15,
};

export interface PriorityFactor {
  code: string;
  points: number;
  /** Código/faixa explicável — nunca valor bruto nem texto do cliente. */
  detail: string;
}

export interface PriorityResult {
  score: number;
  factors: PriorityFactor[];
  version: string;
}

/**
 * Entrada declarada da prioridade. Não há valor, estágio, texto livre nem
 * dado sensível aqui — por construção, não por disciplina de quem chama.
 */
export interface PriorityInput {
  /** Completude do cadastro 0–100 (nome, empresa, canais válidos). */
  completenessScore: number;
  /** Contexto só de follow-ups 0–100 (ver followupContextScore). */
  contextScore: number;
  /** Data do último follow-up/interação registrada, se existir. */
  lastFollowupAt: string | null;
}

/**
 * Contexto da prioridade: só follow-up, renormalizado para 0–100.
 *
 * A suficiência do snapshot (2.8) mistura componentes legados de negócio —
 * estágio da oportunidade, produto, perda/desfecho, proposta/compra,
 * responsável e consistência (que pode cair por divergência de estágio).
 * Nada disso alimenta a `priority@2`: entram apenas interação datada
 * (20 na rubrica) e conteúdo da última interação (15), renormalizados
 * sobre o teto dos dois (35). Breakdown só com legado vale 0; follow-up
 * completo vale 100 com ou sem legado ao lado.
 */
export function followupContextScore(breakdown: Record<string, number>): number {
  const dated = Math.min(20, Math.max(0, breakdown.interaction_dated ?? 0));
  const content = Math.min(15, Math.max(0, breakdown.last_interaction_content ?? 0));
  return Math.round(((dated + content) / 35) * 100);
}

const DAY_MS = 86_400_000;

/** Diferença de datas UTC — mesma granularidade do engine 1.1.0. */
export function daysBetweenUtc(fromIso: string, asOf: Date): number {
  return Math.floor(asOf.getTime() / DAY_MS) - Math.floor(new Date(fromIso).getTime() / DAY_MS);
}

function bandPoints(
  bands: { maxDays: number; points: number; code: string }[],
  days: number,
): { points: number; code: string } {
  for (const band of bands) {
    if (days <= band.maxDays) return { points: band.points, code: band.code };
  }
  return { points: 0, code: 'absent' };
}

const clampScore = (v: number) => Math.min(100, Math.max(0, Math.round(v)));

function scaledFactor(code: string, score: number, cap: number): PriorityFactor {
  const s = clampScore(score);
  const detail = s >= 75 ? `${code}_high` : s >= 40 ? `${code}_medium` : `${code}_low`;
  return { code, points: Math.round((s / 100) * cap), detail };
}

export function computePriority(
  input: PriorityInput,
  asOf: Date,
  config: PriorityConfig = PRIORITY_CONFIG_V2,
): PriorityResult {
  const factors: PriorityFactor[] = [
    scaledFactor('completeness', input.completenessScore, config.caps.completeness),
    scaledFactor('context', input.contextScore, config.caps.context),
  ];
  if (input.lastFollowupAt) {
    const days = Math.max(0, daysBetweenUtc(input.lastFollowupAt, asOf));
    const band = bandPoints(config.followupAgeBands, days);
    factors.push({
      code: 'followup_age',
      points: Math.min(band.points, config.caps.followupAge),
      detail: band.code,
    });
  } else {
    factors.push({
      code: 'followup_age',
      points: config.followupAbsentPoints,
      detail: 'followup_absent',
    });
  }
  return {
    score: factors.reduce((sum, f) => sum + f.points, 0),
    factors,
    version: config.version,
  };
}

/**
 * Completude do cadastro (0–100), só presença declarada: nome 30, empresa 25,
 * canal válido abordável 25, segundo tipo de canal válido 20.
 */
export function completenessScore(input: {
  hasName: boolean;
  hasCompany: boolean;
  validChannelTypes: readonly string[];
}): number {
  const types = new Set(input.validChannelTypes);
  return (
    (input.hasName ? 30 : 0) +
    (input.hasCompany ? 25 : 0) +
    (types.size >= 1 ? 25 : 0) +
    (types.size >= 2 ? 20 : 0)
  );
}

/**
 * Percentil de cada valor dentro do conjunto (0–100): fração de valores
 * estritamente menores, em %. Empates têm o mesmo percentil. Conjunto de um
 * só valor → 100 (é o maior da lista). Determinístico e sem moeda: quem
 * chama separa por moeda antes (D-4).
 */
export function valuePercentiles(values: number[]): number[] {
  if (values.length === 0) return [];
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return [100];
  // Primeira posição de cada valor na ordenação = quantos são estritamente
  // menores (empates dividem o mesmo percentil), em O(n log n).
  const firstIndex = new Map<number, number>();
  sorted.forEach((v, i) => {
    if (!firstIndex.has(v)) firstIndex.set(v, i);
  });
  return values.map((v) => Math.round((firstIndex.get(v)! / (sorted.length - 1)) * 100));
}

/**
 * Moeda predominante de um conjunto de deals com valor: a com mais deals;
 * empate resolve pela menor moeda (ordem alfabética), nunca pela ordem de
 * leitura. Sem nenhum deal com valor → null.
 */
export function predominantCurrency(currencies: (string | null)[]): string | null {
  const counts = new Map<string, number>();
  for (const c of currencies) {
    if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const currency of [...counts.keys()].sort()) {
    if (best === null || counts.get(currency)! > counts.get(best)!) best = currency;
  }
  return best;
}

/**
 * Percentil de valor por contato (D-4): só entram valores positivos com
 * moeda explícita — moeda nunca é assumida, então valor sem moeda vale 0
 * declarado (fora do mapa), mesmo se todos os valores forem sem moeda.
 * A comparação é só dentro da moeda predominante; as demais valem 0.
 */
export function valuePercentilesByContact(
  entries: { contactId: string; amount: number | null; currency: string | null }[],
): { currency: string | null; percentileByContact: Map<string, number> } {
  const withValue = entries.filter((e) => e.amount !== null && e.amount > 0 && e.currency !== null);
  const currency = predominantCurrency(withValue.map((e) => e.currency));
  const inCurrency = currency === null ? [] : withValue.filter((e) => e.currency === currency);
  const percentiles = valuePercentiles(inCurrency.map((e) => e.amount!));
  const percentileByContact = new Map<string, number>();
  inCurrency.forEach((e, i) => percentileByContact.set(e.contactId, percentiles[i]!));
  return { currency, percentileByContact };
}

// ---------------------------------------------------------------------------
// Agregação de elegibilidade por contato (D-3): elegível se ≥1 destino
// elegível nos canais da lista; destino escolhido determinístico (ordem de
// preferência dos canais da lista, menor contact_channel_id no canal);
// não elegível agrega o mais restritivo: blocked > unknown > ineligible.
// ---------------------------------------------------------------------------

export interface AggregatedEligibility {
  result: EligibilityResult;
  reason: EligibilityReason;
  chosen: EligibilityDecision | null;
  decisions: EligibilityDecision[];
}

const RESTRICTIVENESS: Record<EligibilityResult, number> = {
  blocked: 3,
  unknown: 2,
  ineligible: 1,
  eligible: 0,
};

export function aggregateEligibility(
  decisions: EligibilityDecision[],
  channelPreference: string[],
): AggregatedEligibility {
  if (decisions.length === 0) {
    return { result: 'ineligible', reason: 'no_channel', chosen: null, decisions };
  }
  const eligible = decisions.filter((d) => d.result === 'eligible');
  if (eligible.length > 0) {
    const rank = (channel: string | null) => {
      const i = channel === null ? -1 : channelPreference.indexOf(channel);
      return i === -1 ? channelPreference.length : i;
    };
    const chosen = [...eligible].sort((a, b) => {
      const byChannel = rank(a.channel) - rank(b.channel);
      if (byChannel !== 0) return byChannel;
      return a.contactChannelId < b.contactChannelId ? -1 : 1;
    })[0]!;
    return { result: 'eligible', reason: chosen.reason, chosen, decisions };
  }
  const worst = [...decisions].sort((a, b) => {
    const byRestrictiveness = RESTRICTIVENESS[b.result] - RESTRICTIVENESS[a.result];
    if (byRestrictiveness !== 0) return byRestrictiveness;
    // Desempate estável entre motivos do mesmo resultado.
    if (a.reason !== b.reason) return a.reason < b.reason ? -1 : 1;
    return a.contactChannelId < b.contactChannelId ? -1 : 1;
  })[0]!;
  return { result: worst.result, reason: worst.reason, chosen: null, decisions };
}

/**
 * Ordem da lista (D-5): elegíveis por score desc, desempate contact_id asc;
 * não elegíveis depois, também por contact_id — sem nota nem posição de
 * prioridade fingida. Mesma entrada → mesma ordem, entrada embaralhada
 * inclusive.
 */
export function compareCandidates(
  a: { contactId: string; eligibilityResult: string; priorityScore: number | null },
  b: { contactId: string; eligibilityResult: string; priorityScore: number | null },
): number {
  const aEligible = a.eligibilityResult === 'eligible';
  const bEligible = b.eligibilityResult === 'eligible';
  if (aEligible !== bEligible) return aEligible ? -1 : 1;
  if (aEligible && bEligible && a.priorityScore !== b.priorityScore) {
    return (b.priorityScore ?? 0) - (a.priorityScore ?? 0);
  }
  return a.contactId < b.contactId ? -1 : a.contactId > b.contactId ? 1 : 0;
}
