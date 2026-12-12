import { describe, expect, it } from 'vitest';
import type { EligibilityDecision } from '../src/policy';
import {
  aggregateEligibility,
  compareCandidates,
  computePriority,
  predominantCurrency,
  valuePercentiles,
  valuePercentilesByContact,
  type PriorityInput,
} from '../src/recovery';

/**
 * Etapa 2.9 — unidade da prioridade (D10/D-4/D-5) e da agregação de
 * elegibilidade (D-3): determinismo, sensível fora, fator ausente = 0
 * declarado, precedência do agregado e desempate estável.
 */

const AS_OF = new Date('2026-12-12T12:00:00.000Z');

const baseInput: PriorityInput = {
  universe: 'lead',
  stage: 'proposal',
  sufficiencyLevel: 'sufficient',
  lastInteractionAt: '2026-11-22T00:00:00.000Z',
  lastPurchaseAt: null,
  valuePercentile: 80,
  valueCurrency: 'BRL',
};

function decision(
  partial: Partial<EligibilityDecision> & { contactChannelId: string },
): EligibilityDecision {
  return {
    organizationId: 'org',
    contactId: 'contact',
    channel: 'whatsapp',
    purpose: 'commercial_reactivation',
    result: 'ineligible',
    reason: 'no_evidence',
    evaluatedAt: AS_OF.toISOString(),
    rulesVersion: 'eligibility-v1',
    ...partial,
  };
}

describe('computePriority (priority@1)', () => {
  it('soma fatores com teto e detalhe em código, sem valor bruto', () => {
    const r = computePriority(baseInput, AS_OF);
    // recência 20d → 24; estágio proposal → 25; valor p80 → 12; suficiência → 15.
    expect(r.score).toBe(24 + 25 + 12 + 15);
    expect(r.version).toBe('priority@1');
    expect(r.factors.map((f) => f.code)).toEqual(['recency', 'stage', 'value', 'sufficiency']);
    expect(r.factors.find((f) => f.code === 'value')!.detail).toBe('value_top_25pct:BRL');
    expect(JSON.stringify(r.factors)).not.toMatch(/\d{4,}/);
  });

  it('fator ausente vale 0 declarado, nunca estimado', () => {
    const r = computePriority(
      {
        universe: 'customer',
        stage: 'unknown',
        sufficiencyLevel: 'insufficient',
        lastInteractionAt: null,
        lastPurchaseAt: null,
        valuePercentile: null,
        valueCurrency: null,
      },
      AS_OF,
    );
    expect(r.factors).toContainEqual({ code: 'recency', points: 0, detail: 'recency_absent' });
    expect(r.factors).toContainEqual({ code: 'value', points: 0, detail: 'value_absent' });
    expect(r.factors).toContainEqual({
      code: 'purchase_recency',
      points: 0,
      detail: 'purchase_absent',
    });
    expect(r.score).toBe(3);
  });

  it('faixas de recência nas fronteiras (dia-calendário UTC)', () => {
    const at = (iso: string) =>
      computePriority({ ...baseInput, lastInteractionAt: iso }, AS_OF).factors[0]!;
    expect(at('2026-12-05T23:59:00.000Z').points).toBe(30); // 7 dias de calendário
    expect(at('2026-12-04T00:00:00.000Z').points).toBe(24); // 8
    expect(at('2026-11-12T00:00:00.000Z').points).toBe(24); // 30
    expect(at('2026-11-11T00:00:00.000Z').points).toBe(18); // 31
    expect(at('2025-12-11T00:00:00.000Z').points).toBe(2); // > 365
  });

  it('cliente soma tempo desde a compra; lead não tem o fator', () => {
    const customer = computePriority(
      { ...baseInput, universe: 'customer', lastPurchaseAt: '2026-06-01T00:00:00.000Z' },
      AS_OF,
    );
    // 2026-06-01 → 2026-12-12 = 194 dias de calendário: faixa 181–365.
    expect(customer.factors.find((f) => f.code === 'purchase_recency')!.points).toBe(12);
    const lead = computePriority(baseInput, AS_OF);
    expect(lead.factors.some((f) => f.code === 'purchase_recency')).toBe(false);
  });

  it('sensível fora por construção: a entrada não tem campo sensível', () => {
    // A garantia é do tipo: PriorityInput não carrega hasSensitiveData,
    // inferência nem texto livre. Dois contatos idênticos nos campos
    // declarados têm o mesmo score, qualquer que seja a marca sensível —
    // ela só aparece como requiresHumanReview/teto no snapshot.
    const a = computePriority(baseInput, AS_OF);
    const b = computePriority({ ...baseInput }, AS_OF);
    expect(a).toEqual(b);
    expect(Object.keys(baseInput)).not.toContain('hasSensitiveData');
  });
});

describe('valuePercentiles e predominantCurrency (D-4)', () => {
  it('percentil por fração abaixo; empate igual; único = 100', () => {
    expect(valuePercentiles([10, 20, 30, 40])).toEqual([0, 33, 67, 100]);
    expect(valuePercentiles([10, 10, 30])).toEqual([0, 0, 100]);
    expect(valuePercentiles([42])).toEqual([100]);
    expect(valuePercentiles([])).toEqual([]);
  });

  it('moeda predominante com desempate alfabético, sem conversão', () => {
    expect(predominantCurrency(['BRL', 'USD', 'BRL'])).toBe('BRL');
    expect(predominantCurrency(['USD', 'BRL'])).toBe('BRL');
    expect(predominantCurrency([null, null])).toBeNull();
    expect(predominantCurrency([])).toBeNull();
  });

  it('valor sem moeda não ganha percentil, mesmo se todos forem sem moeda', () => {
    const allNull = valuePercentilesByContact([
      { contactId: 'a', amount: 100, currency: null },
      { contactId: 'b', amount: 9000, currency: null },
    ]);
    expect(allNull.currency).toBeNull();
    expect(allNull.percentileByContact.size).toBe(0);
  });

  it('moeda mista: só a predominante pontua; sem moeda e minoritária valem 0', () => {
    const mixed = valuePercentilesByContact([
      { contactId: 'a', amount: 100, currency: 'BRL' },
      { contactId: 'b', amount: 300, currency: 'BRL' },
      { contactId: 'c', amount: 99999, currency: null },
      { contactId: 'd', amount: 99999, currency: 'USD' },
      { contactId: 'e', amount: 0, currency: 'BRL' },
      { contactId: 'f', amount: null, currency: 'BRL' },
    ]);
    expect(mixed.currency).toBe('BRL');
    expect([...mixed.percentileByContact.entries()].sort()).toEqual([
      ['a', 0],
      ['b', 100],
    ]);
  });
});

describe('aggregateEligibility (D-3)', () => {
  it('elegível se ≥1 destino elegível; escolhido pela preferência de canais', () => {
    const agg = aggregateEligibility(
      [
        decision({
          contactChannelId: 'b-email',
          channel: 'email',
          result: 'eligible',
          reason: 'permission_granted',
        }),
        decision({
          contactChannelId: 'a-whats',
          channel: 'whatsapp',
          result: 'eligible',
          reason: 'permission_granted',
        }),
        decision({
          contactChannelId: 'c-phone',
          channel: 'phone',
          result: 'blocked',
          reason: 'suppressed',
        }),
      ],
      ['whatsapp', 'email', 'phone'],
    );
    expect(agg.result).toBe('eligible');
    expect(agg.chosen!.contactChannelId).toBe('a-whats');
    // A supressão vizinha não some: todas as decisões ficam nas refs.
    expect(agg.decisions).toHaveLength(3);
  });

  it('desempate do destino pelo menor id dentro do canal preferido', () => {
    const agg = aggregateEligibility(
      [
        decision({
          contactChannelId: 'zzz',
          result: 'eligible',
          reason: 'permission_granted',
        }),
        decision({
          contactChannelId: 'aaa',
          result: 'eligible',
          reason: 'permission_granted',
        }),
      ],
      ['whatsapp'],
    );
    expect(agg.chosen!.contactChannelId).toBe('aaa');
  });

  it('precedência blocked > unknown > ineligible, com o motivo do mais restritivo', () => {
    const agg = aggregateEligibility(
      [
        decision({ contactChannelId: '1', result: 'ineligible', reason: 'no_evidence' }),
        decision({ contactChannelId: '2', result: 'unknown', reason: 'keyring_unavailable' }),
        decision({ contactChannelId: '3', result: 'blocked', reason: 'permission_revoked' }),
      ],
      ['whatsapp'],
    );
    expect(agg).toMatchObject({ result: 'blocked', reason: 'permission_revoked', chosen: null });

    const unknownOnly = aggregateEligibility(
      [
        decision({ contactChannelId: '1', result: 'ineligible', reason: 'permission_expired' }),
        decision({ contactChannelId: '2', result: 'unknown', reason: 'inconsistent_data' }),
      ],
      ['whatsapp'],
    );
    expect(unknownOnly).toMatchObject({ result: 'unknown', reason: 'inconsistent_data' });
  });

  it('sem destino nos canais da lista → ineligible/no_channel', () => {
    expect(aggregateEligibility([], ['whatsapp'])).toMatchObject({
      result: 'ineligible',
      reason: 'no_channel',
      chosen: null,
    });
  });
});

describe('compareCandidates (D-5)', () => {
  const cand = (contactId: string, result: string, score: number | null) => ({
    contactId,
    eligibilityResult: result,
    priorityScore: score,
  });

  it('elegíveis por score desc, empate por contact_id; não elegíveis depois sem nota', () => {
    const input = [
      cand('c3', 'blocked', null),
      cand('c2', 'eligible', 50),
      cand('c1', 'eligible', 50),
      cand('c4', 'eligible', 80),
      cand('c0', 'unknown', null),
    ];
    const sorted = [...input].sort(compareCandidates).map((c) => c.contactId);
    expect(sorted).toEqual(['c4', 'c1', 'c2', 'c0', 'c3']);
  });

  it('mesma entrada embaralhada → mesma ordem', () => {
    const input = [
      cand('a', 'eligible', 10),
      cand('b', 'eligible', 90),
      cand('c', 'ineligible', null),
      cand('d', 'eligible', 90),
    ];
    const first = [...input].sort(compareCandidates).map((c) => c.contactId);
    const shuffled = [input[2]!, input[3]!, input[0]!, input[1]!]
      .sort(compareCandidates)
      .map((c) => c.contactId);
    expect(shuffled).toEqual(first);
  });
});
