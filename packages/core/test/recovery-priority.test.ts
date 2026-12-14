import { describe, expect, it } from 'vitest';
import type { EligibilityDecision } from '../src/policy';
import {
  aggregateEligibility,
  compareCandidates,
  completenessScore,
  computePriority,
  followupContextScore,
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
  completenessScore: 100,
  contextScore: 80,
  lastFollowupAt: '2026-11-22T00:00:00.000Z',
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

describe('computePriority (priority@2)', () => {
  it('soma completude, contexto e tempo desde o último follow-up', () => {
    const r = computePriority(baseInput, AS_OF);
    // completude 100 → 35; contexto 80 → 28; follow-up há 20d → 12.
    expect(r.score).toBe(35 + 28 + 12);
    expect(r.version).toBe('priority@2');
    expect(r.factors.map((f) => f.code)).toEqual(['completeness', 'context', 'followup_age']);
    expect(JSON.stringify(r.factors)).not.toMatch(/\d{4,}/);
  });

  it('sem valor, estágio ou recência de frescor na entrada', () => {
    expect(Object.keys(baseInput)).toEqual(['completenessScore', 'contextScore', 'lastFollowupAt']);
  });

  it('sem follow-up registrado vale faixa intermediária declarada', () => {
    const r = computePriority(
      { completenessScore: 0, contextScore: 0, lastFollowupAt: null },
      AS_OF,
    );
    expect(r.factors).toContainEqual({
      code: 'followup_age',
      points: 15,
      detail: 'followup_absent',
    });
    expect(r.score).toBe(15);
  });

  it('lead parado há mais tempo pontua mais (fronteiras UTC)', () => {
    const at = (iso: string) =>
      computePriority({ ...baseInput, lastFollowupAt: iso }, AS_OF).factors[2]!;
    expect(at('2026-12-05T23:59:00.000Z').points).toBe(5); // 7 dias
    expect(at('2026-12-04T00:00:00.000Z').points).toBe(12); // 8
    expect(at('2026-11-11T00:00:00.000Z').points).toBe(20); // 31
    expect(at('2026-06-01T00:00:00.000Z').points).toBe(30); // > 180
  });

  it('contexto só de follow-up: legado de estágio/proposta não pontua', () => {
    const legacyOnly = {
      interaction_dated: 0,
      last_interaction_content: 0,
      opportunity_stage: 15,
      product_interest: 15,
      loss_or_outcome: 15,
      proposal_or_purchase: 10,
      owner: 5,
      consistency: 5,
    };
    expect(followupContextScore(legacyOnly)).toBe(0);
    // Renormalização sobre 20+15: só data → 57; só conteúdo → 43.
    expect(followupContextScore({ interaction_dated: 20 })).toBe(57);
    expect(followupContextScore({ last_interaction_content: 15 })).toBe(43);
    // Follow-up completo vale 100 com ou sem legado ao lado.
    expect(followupContextScore({ interaction_dated: 20, last_interaction_content: 15 })).toBe(100);
    expect(
      followupContextScore({ ...legacyOnly, interaction_dated: 20, last_interaction_content: 15 }),
    ).toBe(100);
    expect(followupContextScore({})).toBe(0);
  });

  it('completude só por presença declarada', () => {
    expect(
      completenessScore({
        hasName: true,
        hasCompany: true,
        validChannelTypes: ['whatsapp', 'email'],
      }),
    ).toBe(100);
    expect(completenessScore({ hasName: true, hasCompany: false, validChannelTypes: [] })).toBe(30);
    expect(
      completenessScore({
        hasName: false,
        hasCompany: false,
        validChannelTypes: ['email', 'email'],
      }),
    ).toBe(25);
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
