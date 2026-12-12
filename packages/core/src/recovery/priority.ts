import type { ContextPackage } from '../context';
import type { EligibilityDecision, EligibilityReason, EligibilityResult } from '../policy';

/**
 * Etapa 2.9 — prioridade determinística e explicável (D10, decisões D-4/D-5
 * aprovadas por Marlon em 2026-12-12).
 *
 * Função pura sobre campos declarados do `ContextPackage` (2.8) e do deal
 * relevante: nunca texto livre, nunca inferência, nunca dado sensível
 * (D13). Dois contatos idênticos exceto `has_sensitive_data` têm o mesmo
 * score — a marca só liga revisão humana e o teto de estratégia já aplicado
 * no snapshot. Fator sem dado vale 0 e aparece como ausente; nada é
 * estimado. Pesos e faixas são PROPOSTA versionada (`priority@1`), a
 * calibrar com base real; mudança só com nova versão e registro.
 */

export const PRIORITY_VERSION = 'priority@1';

export interface PriorityConfig {
  version: typeof PRIORITY_VERSION;
  /** Tetos por fator: nenhum fator sozinho decide a lista (D-4). */
  caps: {
    recency: number;
    stage: number;
    value: number;
    purchaseRecency: number;
    sufficiency: number;
  };
  /** Faixas de dias (diferença de datas UTC, como o engine 1.1.0). */
  recencyBands: { maxDays: number; points: number; code: string }[];
  purchaseBands: { maxDays: number; points: number; code: string }[];
  stagePoints: Record<string, number>;
  sufficiencyPoints: Record<ContextPackage['sufficiency']['level'], number>;
  /** Faixas de percentil do valor dentro da lista/moeda predominante. */
  valueBands: { minPercentile: number; points: number; code: string }[];
}

export const PRIORITY_CONFIG_V1: PriorityConfig = {
  version: PRIORITY_VERSION,
  caps: { recency: 30, stage: 25, value: 15, purchaseRecency: 15, sufficiency: 15 },
  recencyBands: [
    { maxDays: 7, points: 30, code: 'recency_0_7d' },
    { maxDays: 30, points: 24, code: 'recency_8_30d' },
    { maxDays: 90, points: 18, code: 'recency_31_90d' },
    { maxDays: 180, points: 12, code: 'recency_91_180d' },
    { maxDays: 365, points: 6, code: 'recency_181_365d' },
    { maxDays: Number.POSITIVE_INFINITY, points: 2, code: 'recency_over_365d' },
  ],
  purchaseBands: [
    { maxDays: 180, points: 15, code: 'purchase_0_180d' },
    { maxDays: 365, points: 12, code: 'purchase_181_365d' },
    { maxDays: 730, points: 8, code: 'purchase_366_730d' },
    { maxDays: Number.POSITIVE_INFINITY, points: 4, code: 'purchase_over_730d' },
  ],
  stagePoints: {
    proposal: 25,
    negotiating: 20,
    customer_inactive: 18,
    contacted: 12,
    lost: 10,
    customer_active: 8,
    new: 5,
    won: 0,
    unknown: 0,
  },
  sufficiencyPoints: { sufficient: 15, partial: 9, insufficient: 3 },
  valueBands: [
    { minPercentile: 90, points: 15, code: 'value_top_10pct' },
    { minPercentile: 75, points: 12, code: 'value_top_25pct' },
    { minPercentile: 50, points: 9, code: 'value_top_50pct' },
    { minPercentile: 25, points: 6, code: 'value_top_75pct' },
    { minPercentile: 0, points: 3, code: 'value_present' },
  ],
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
 * Entrada declarada da prioridade. Não há campo sensível, inferência ou
 * texto livre aqui — por construção, não por disciplina de quem chama.
 */
export interface PriorityInput {
  universe: 'customer' | 'lead';
  stage: string;
  sufficiencyLevel: ContextPackage['sufficiency']['level'];
  /** Data do fato `last_interaction` do snapshot, se existir. */
  lastInteractionAt: string | null;
  /** Data do fato `purchase` do snapshot, se existir. */
  lastPurchaseAt: string | null;
  /**
   * Percentil (0–100) do valor do deal relevante dentro da lista calculada,
   * só na moeda predominante (D-4). `null` = sem valor comparável (deal sem
   * amount, moeda minoritária ou sem deal): fator vale 0 declarado.
   */
  valuePercentile: number | null;
  /** Moeda do deal relevante quando o percentil existe; só para o detalhe. */
  valueCurrency: string | null;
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

export function computePriority(
  input: PriorityInput,
  asOf: Date,
  config: PriorityConfig = PRIORITY_CONFIG_V1,
): PriorityResult {
  const factors: PriorityFactor[] = [];

  if (input.lastInteractionAt) {
    const days = Math.max(0, daysBetweenUtc(input.lastInteractionAt, asOf));
    const band = bandPoints(config.recencyBands, days);
    factors.push({
      code: 'recency',
      points: Math.min(band.points, config.caps.recency),
      detail: band.code,
    });
  } else {
    factors.push({ code: 'recency', points: 0, detail: 'recency_absent' });
  }

  factors.push({
    code: 'stage',
    points: Math.min(config.stagePoints[input.stage] ?? 0, config.caps.stage),
    detail: `stage_${input.stage}`,
  });

  if (input.valuePercentile !== null) {
    const band =
      config.valueBands.find((b) => input.valuePercentile! >= b.minPercentile) ??
      config.valueBands[config.valueBands.length - 1]!;
    factors.push({
      code: 'value',
      points: Math.min(band.points, config.caps.value),
      detail: input.valueCurrency ? `${band.code}:${input.valueCurrency}` : band.code,
    });
  } else {
    factors.push({ code: 'value', points: 0, detail: 'value_absent' });
  }

  if (input.universe === 'customer') {
    if (input.lastPurchaseAt) {
      const days = Math.max(0, daysBetweenUtc(input.lastPurchaseAt, asOf));
      const band = bandPoints(config.purchaseBands, days);
      factors.push({
        code: 'purchase_recency',
        points: Math.min(band.points, config.caps.purchaseRecency),
        detail: band.code,
      });
    } else {
      factors.push({ code: 'purchase_recency', points: 0, detail: 'purchase_absent' });
    }
  }

  factors.push({
    code: 'sufficiency',
    points: Math.min(config.sufficiencyPoints[input.sufficiencyLevel], config.caps.sufficiency),
    detail: `sufficiency_${input.sufficiencyLevel}`,
  });

  return {
    score: factors.reduce((sum, f) => sum + f.points, 0),
    factors,
    version: config.version,
  };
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
