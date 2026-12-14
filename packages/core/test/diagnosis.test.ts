import { describe, expect, it } from 'vitest';
import {
  aggregateApproachReport,
  buildCandidateDiagnosis,
  dispatchDiagnosisPlan,
  normalizeStoredPayload,
  selectBestCandidates,
  toStoredPlanCandidate,
  validateReportPeriod,
} from '../src/diagnosis';
import type { ContextPackage } from '../src/context';
import type { RecoveryCandidateDetail, RecoveryCandidateView } from '../src/recovery';

const CONTACT = '11111111-1111-4111-8111-111111111111';
const DEAL = '22222222-2222-4222-8222-222222222222';

function pkg(overrides: Partial<ContextPackage> = {}): ContextPackage {
  return {
    engineVersion: 'context@1.1.1',
    contactId: CONTACT,
    universe: 'lead',
    asOf: '2026-12-13T00:00:00.000Z',
    inputFingerprint: 'a'.repeat(64),
    timeline: [],
    timelineTotal: 0,
    facts: [
      {
        id: 'fact-proposal',
        kind: 'proposal_sent',
        statement: 'Proposta enviada e sem retorno.',
        evidence: [{ type: 'deal', id: DEAL }],
        origin: 'structured',
      },
      {
        id: 'fact-owner',
        kind: 'owner',
        statement: 'Responsável interno definido.',
        evidence: [{ type: 'contact', id: CONTACT }],
        origin: 'structured',
      },
    ],
    inferences: [],
    unknowns: [{ field: 'budget', impact: 'medium' }],
    conflicts: [],
    stage: 'proposal',
    interruption: 'no_reply',
    sufficiency: { level: 'partial', score: 60, breakdown: {} },
    strategy: 'partial_contextual',
    strategyReason: 'proposal_without_reply',
    requiresHumanReview: false,
    usableForMessage: { factIds: ['fact-proposal'], inferenceIds: [] },
    ...overrides,
  };
}

function detail(overrides: Partial<RecoveryCandidateDetail> = {}): RecoveryCandidateDetail {
  return {
    candidateId: '33333333-3333-4333-8333-333333333333',
    contactId: CONTACT,
    fullName: 'Maria Sintética',
    companyName: 'Empresa Demo',
    universe: 'lead',
    eligibilityResult: 'eligible',
    eligibilityReason: 'eligible',
    chosenChannel: 'whatsapp',
    chosenChannelMasked: '••• 0000',
    channels: [],
    contextSnapshotId: null,
    strategy: 'partial_contextual',
    requiresHumanReview: false,
    priorityScore: 80,
    priorityFactors: [],
    priorityVersion: 'priority@1',
    evaluatedAt: '2026-12-13T00:00:00.000Z',
    eligibilityRefs: [],
    contextPackage: pkg(),
    ...overrides,
  };
}

describe('diagnóstico ancorado', () => {
  it('follow-up e mensagem citam só fato utilizável com evidência', () => {
    const plan = buildCandidateDiagnosis(detail());
    expect(plan.diagnosis.followups).toHaveLength(1);
    expect(plan.diagnosis.followups[0]!.evidence[0]).toMatchObject({
      factId: 'fact-proposal',
      refs: [{ type: 'deal', id: DEAL }],
    });
    expect(plan.messages).toHaveLength(3);
    expect(plan.messages[0]!.body).toContain('Proposta enviada e sem retorno.');
    expect(plan.messages[0]!.factIds).toEqual(['fact-proposal']);
    expect(plan.messages.every((m) => m.body.includes('PARAR'))).toBe(true);
    expect(plan.diagnosis.insufficiency.declared).toContain('parcial');
  });

  it('sem contexto: insuficiência declarada e mensagem neutra sem inventar', () => {
    const plan = buildCandidateDiagnosis(detail({ contextPackage: null }));
    expect(plan.diagnosis.followups).toEqual([]);
    expect(plan.diagnosis.insufficiency.declared).toContain('insuficiente');
    expect(plan.messages.every((m) => m.factIds.length === 0)).toBe(true);
    expect(plan.messages[0]!.body).not.toContain('Proposta');
  });
});

describe('payload sem PII duplicada', () => {
  it('persistido guarda só ids/metadados, sem nome/fato/corpo', () => {
    const stored = toStoredPlanCandidate(buildCandidateDiagnosis(detail()));
    const json = JSON.stringify(stored);
    expect(json).not.toContain('Maria');
    expect(json).not.toContain('Proposta enviada');
    expect(json).not.toContain('PARAR');
    expect(stored).toEqual({
      contactId: CONTACT,
      priorityScore: 80,
      factIds: ['fact-proposal'],
      insufficiency: { level: 'partial', score: 60 },
    });
  });

  it('payload legado com PII é normalizado descartando nome/fato/corpo', () => {
    const legacy = {
      candidates: [buildCandidateDiagnosis(detail())],
      excludedForReview: 2,
      selectionApproved: [CONTACT],
    };
    const normalized = normalizeStoredPayload(legacy);
    const json = JSON.stringify(normalized);
    expect(json).not.toContain('Maria');
    expect(json).not.toContain('Proposta enviada');
    expect(normalized.candidates[0]!.factIds).toEqual(['fact-proposal']);
    expect(normalized.selectionApproved).toEqual([CONTACT]);
  });
});

describe('bot seleciona melhores', () => {
  it('só elegíveis, por prioridade, revisão humana fora', () => {
    const base = detail();
    const candidates: RecoveryCandidateView[] = [
      { ...base, contactId: 'a', priorityScore: 50 },
      { ...base, contactId: 'b', priorityScore: 90 },
      { ...base, contactId: 'c', priorityScore: 99, requiresHumanReview: true },
      { ...base, contactId: 'd', priorityScore: null, eligibilityResult: 'blocked' },
    ];
    const { selected, excludedForReview } = selectBestCandidates(candidates, 10);
    expect(selected.map((c) => c.contactId)).toEqual(['b', 'a']);
    expect(excludedForReview).toBe(1);
  });

  it('disparo sempre desligado', () => {
    expect(() => dispatchDiagnosisPlan()).toThrowError(/desligado/);
  });
});

describe('relatórios por data', () => {
  it('dias sem movimento entram com zero e vazio é honesto', () => {
    const report = aggregateApproachReport([], '2026-12-01', '2026-12-03');
    expect(report.days).toHaveLength(3);
    expect(report.empty).toBe(true);
    expect(report.totals).toEqual({
      contacted: 0,
      replies: 0,
      handedOff: 0,
      lostExplicit: 0,
      lostExhausted: 0,
      optOuts: 0,
    });
    expect(report.definitions.handedOff).toContain('vendedor');
  });

  it('soma números reais por dia', () => {
    const report = aggregateApproachReport(
      [
        {
          date: '2026-12-02',
          contacted: 4,
          replies: 2,
          handedOff: 1,
          lostExplicit: 1,
          lostExhausted: 2,
          optOuts: 1,
        },
      ],
      '2026-12-01',
      '2026-12-03',
    );
    expect(report.empty).toBe(false);
    expect(report.totals.contacted).toBe(4);
    expect(report.days[0]!.contacted).toBe(0);
    expect(report.days[1]!.handedOff).toBe(1);
    expect(report.totals.lostExplicit).toBe(1);
    expect(report.totals.lostExhausted).toBe(2);
    expect(report.definitions.pipeline).toContain('sem valor em R$');
  });

  it('período inválido recusa antes de query (validação pura)', () => {
    expect(() => validateReportPeriod('2026-12-03', '2026-12-01')).toThrow();
    expect(() => validateReportPeriod('01/12/2026', '2026-12-01')).toThrow();
    expect(() => validateReportPeriod('2026-02-30', '2026-03-01')).toThrow();
    expect(() => validateReportPeriod('2025-01-01', '2026-12-31')).toThrow();
    expect(() => aggregateApproachReport([], '2026-12-03', '2026-12-01')).toThrow();
  });

  it('definições validadas: primeira mensagem, UTC explícito, pipeline foto', () => {
    const report = aggregateApproachReport([], '2026-12-01', '2026-12-01');
    expect(report.timezone).toBe('UTC');
    expect(report.definitions.contacted).toContain('1ª mensagem');
    expect(report.definitions.pipeline).toContain('foto');
    expect(report.definitions.pipeline).toContain('seleção aprovada');
  });
});
