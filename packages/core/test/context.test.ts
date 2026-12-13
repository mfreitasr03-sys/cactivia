import { describe, expect, it } from 'vitest';
import { FakeLlm, type LlmProvider } from '../src/ai';
import {
  buildContextPackage,
  canonicalJson,
  contextFingerprint,
  validatePackageEvidence,
  type ContextProjection,
} from '../src/context';

const AS_OF = new Date('2026-12-12T12:00:00.000Z');
const CONTACT_ID = '00000000-0000-4000-8000-000000000101';
const DEAL_ID = '00000000-0000-4000-8000-000000000102';
const EVENT_ID = '00000000-0000-4000-8000-000000000103';
const EVENT2_ID = '00000000-0000-4000-8000-000000000104';

function baseProjection(): ContextProjection {
  return {
    contact: {
      id: CONTACT_ID,
      universe: 'lead',
      lifecycleStage: null,
      ownerName: 'Ana',
      lastInteractionAt: null,
      hasSensitiveData: false,
      companyId: null,
    },
    company: null,
    deals: [
      {
        id: DEAL_ID,
        title: null,
        stage: 'negotiation',
        status: 'open',
        amount: null,
        currency: null,
        productNames: ['Plano Pro'],
        lossReasonCode: null,
        openedAt: '2026-11-01T00:00:00.000Z',
        closedAt: null,
      },
    ],
    events: [
      {
        id: EVENT_ID,
        type: 'message',
        direction: 'inbound',
        occurredAt: '2026-12-01T00:00:00.000Z',
        dealId: DEAL_ID,
        hasSummary: true,
        hasBody: false,
      },
      {
        id: EVENT2_ID,
        type: 'call',
        direction: 'outbound',
        occurredAt: '2026-12-05T00:00:00.000Z',
        dealId: null,
        hasSummary: true,
        hasBody: false,
      },
    ],
    observations: [],
  };
}

describe('buildContextPackage (função pura)', () => {
  it('sem histórico → insufficient + neutral, sem erro', () => {
    const p = baseProjection();
    p.deals = [];
    p.events = [];
    p.contact.ownerName = null;
    const pkg = buildContextPackage(p, AS_OF);
    expect(pkg.sufficiency).toMatchObject({ level: 'insufficient', score: 0 });
    expect(pkg.strategy).toBe('neutral');
    expect(pkg.strategyReason).toBe('no_history');
    expect(pkg.usableForMessage.factIds).toEqual([]);
    expect(pkg.inferences).toEqual([]);
  });

  it('fato de etapa traduz a situação e rotula situação × etapa (resíduo demo)', () => {
    const pkg = buildContextPackage(baseProjection(), AS_OF);
    const fact = pkg.facts.find((f) => f.kind === 'stage');
    expect(fact?.statement).toBe('Oportunidade mais recente: situação aberta, etapa negotiation');
    expect(fact?.statement).not.toContain('open');
    const lost = baseProjection();
    lost.deals[0] = { ...lost.deals[0]!, status: 'lost', stage: null };
    const lostFact = buildContextPackage(lost, AS_OF).facts.find((f) => f.kind === 'stage');
    expect(lostFact?.statement).toBe('Oportunidade mais recente: situação perdida');
  });

  it('determinismo: mesma entrada → JSON idêntico; ordem embaralhada → mesmo pacote', () => {
    const a = buildContextPackage(baseProjection(), AS_OF);
    const shuffled = baseProjection();
    shuffled.events = [...shuffled.events].reverse();
    const b = buildContextPackage(shuffled, AS_OF);
    expect(canonicalJson(b)).toBe(canonicalJson(a));
    expect(b.inputFingerprint).toBe(a.inputFingerprint);
  });

  it('fingerprint muda com a entrada e com o dia, não com a hora do mesmo dia', () => {
    const p = baseProjection();
    const morning = contextFingerprint(p, 'context@1.0.0', new Date('2026-12-12T01:00:00Z'));
    const night = contextFingerprint(p, 'context@1.0.0', new Date('2026-12-12T23:00:00Z'));
    const nextDay = contextFingerprint(p, 'context@1.0.0', new Date('2026-12-13T01:00:00Z'));
    expect(morning).toBe(night);
    expect(nextDay).not.toBe(morning);
    const changed = baseProjection();
    changed.contact.ownerName = 'Bia';
    expect(contextFingerprint(changed, 'context@1.0.0', AS_OF)).not.toBe(morning);
  });

  it('fronteiras da rubrica: 25 partial, 60 sem conteúdo partial, 60 com conteúdo sufficient', () => {
    const onlyDate = baseProjection();
    onlyDate.deals = [];
    onlyDate.events = [];
    onlyDate.contact.ownerName = null;
    onlyDate.contact.lastInteractionAt = '2026-12-01T00:00:00.000Z';
    expect(buildContextPackage(onlyDate, AS_OF).sufficiency).toMatchObject({
      score: 25,
      level: 'partial',
    });

    const noContent = baseProjection();
    noContent.deals[0]!.productNames = [];
    const pkgNoContent = buildContextPackage(noContent, AS_OF);
    expect(pkgNoContent.sufficiency.score).toBe(60);
    expect(pkgNoContent.sufficiency.level).toBe('partial');

    const withContent = buildContextPackage(baseProjection(), AS_OF);
    expect(withContent.sufficiency.score).toBe(75);
    expect(withContent.sufficiency.level).toBe('sufficient');
    expect(withContent.strategy).toBe('contextual');
  });

  it('teto D13: marca sensível limita estratégia, exige revisão e omite loss_reason', () => {
    const p = baseProjection();
    p.contact.hasSensitiveData = true;
    p.deals[0] = {
      ...p.deals[0]!,
      status: 'lost',
      lossReasonCode: 'price',
      closedAt: '2026-12-10T00:00:00.000Z',
    };
    const pkg = buildContextPackage(p, AS_OF);
    expect(pkg.strategy).toBe('partial_contextual');
    expect(pkg.strategyReason).toBe('capped_by_sensitive_data');
    expect(pkg.requiresHumanReview).toBe(true);
    expect(pkg.facts.map((f) => f.kind)).not.toContain('loss_reason');
    expect(pkg.sufficiency.breakdown['loss_or_outcome']).toBe(0);
  });

  it('conflito perde o sinal de consistência e é registrado', () => {
    const p = baseProjection();
    p.contact.lastInteractionAt = '2026-09-01T00:00:00.000Z';
    const pkg = buildContextPackage(p, AS_OF);
    expect(pkg.conflicts).toContain('last_interaction_diverges_from_timeline');
    expect(pkg.sufficiency.breakdown['consistency']).toBe(0);
  });

  it('timeline resumida respeita o teto e registra o total', () => {
    const p = baseProjection();
    p.events = Array.from({ length: 150 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`,
      type: 'message',
      direction: 'inbound' as const,
      occurredAt: new Date(AS_OF.getTime() - (150 - i) * 3_600_000).toISOString(),
      dealId: null,
      hasSummary: false,
      hasBody: false,
    }));
    const pkg = buildContextPackage(p, AS_OF);
    expect(pkg.timeline).toHaveLength(100);
    expect(pkg.timelineTotal).toBe(150);
    expect(pkg.timeline[0]!.occurredAt < pkg.timeline[99]!.occurredAt).toBe(true);
  });

  it('asOf não filtra futuro: evento/deal/observação posteriores não entram (endurecimento 3)', () => {
    const p = baseProjection();
    p.contact.ownerName = null;
    p.contact.lastInteractionAt = '2027-01-01T00:00:00.000Z';
    p.deals = [
      {
        ...p.deals[0]!,
        status: 'lost',
        lossReasonCode: 'price',
        openedAt: '2027-01-01T00:00:00.000Z',
        closedAt: '2027-02-01T00:00:00.000Z',
      },
    ];
    p.events = [
      {
        id: EVENT_ID,
        type: 'proposal',
        direction: 'outbound',
        occurredAt: '2027-01-01T00:00:00.000Z',
        dealId: DEAL_ID,
        hasSummary: true,
        hasBody: false,
      },
    ];
    p.observations = [
      {
        id: EVENT2_ID,
        entityType: 'contact',
        entityId: CONTACT_ID,
        field: 'owner_name',
        observedAt: '2027-01-01T00:00:00.000Z',
        applied: true,
      },
    ];
    const pkg = buildContextPackage(p, AS_OF);
    expect(pkg.timelineTotal).toBe(0);
    expect(pkg.facts).toEqual([]);
    expect(pkg.strategyReason).toBe('no_history');
    // Fechamento futuro de deal já aberto não afirma perda/compra no asOf.
    const open = baseProjection();
    open.deals[0] = {
      ...open.deals[0]!,
      status: 'lost',
      lossReasonCode: 'price',
      closedAt: '2027-01-01T00:00:00.000Z',
    };
    const pkgOpen = buildContextPackage(open, AS_OF);
    expect(pkgOpen.facts.map((f) => f.kind)).not.toContain('loss_reason');
    expect(pkgOpen.stage).not.toBe('lost');
  });

  it('limiar intradia: mesmo dia UTC, mesmo pacote e fingerprint (endurecimento 5)', () => {
    const p = baseProjection();
    p.events = [
      {
        id: EVENT_ID,
        type: 'proposal',
        direction: 'outbound',
        occurredAt: '2026-12-05T10:00:00.000Z',
        dealId: DEAL_ID,
        hasSummary: false,
        hasBody: false,
      },
    ];
    const before = buildContextPackage(p, new Date('2026-12-12T09:59:00.000Z'));
    const after = buildContextPackage(p, new Date('2026-12-12T10:01:00.000Z'));
    expect(before.interruption).toBe('proposal_no_response');
    expect(after.interruption).toBe('proposal_no_response');
    expect(after.inputFingerprint).toBe(before.inputFingerprint);
    expect({ ...after, asOf: before.asOf }).toEqual(before);
  });

  it('validação de evidência reprova referência inexistente', () => {
    const p = baseProjection();
    const pkg = buildContextPackage(p, AS_OF);
    expect(validatePackageEvidence(pkg, p)).toEqual([]);
    const broken = structuredClone(pkg);
    broken.facts[0]!.evidence = [
      { type: 'timeline_event', id: '00000000-0000-4000-8000-000000009999' },
    ];
    expect(validatePackageEvidence(broken, p)).toHaveLength(1);
  });
});

describe('porta LlmProvider / FakeLlm (D-7)', () => {
  it('FakeLlm vazio não extrai nada', async () => {
    const empty: LlmProvider = new FakeLlm();
    await expect(empty.extract({ events: [] })).resolves.toEqual([]);
  });

  it('FakeLlm devolve fixtures declaradas (cópia defensiva)', async () => {
    const item = {
      kind: 'objection',
      statement: 'Provável objeção',
      evidenceEventIds: [EVENT_ID],
      confidence: 0.9,
    };
    const fake: LlmProvider = new FakeLlm([item]);
    const out = await fake.extract({ events: [] });
    expect(out).toEqual([item]);
    out[0]!.evidenceEventIds.push(EVENT2_ID);
    await expect(fake.extract({ events: [] })).resolves.toEqual([item]);
  });
});
