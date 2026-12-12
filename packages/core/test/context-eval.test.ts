import { describe, expect, it } from 'vitest';
import { EVAL_AS_OF, EVAL_CASES } from '../src/context/__eval__/cases';
import { buildContextPackage, validatePackageEvidence } from '../src/context';

/**
 * Gate do conjunto de referência da Etapa 2.8 (D-4): acerto de nível de
 * suficiência exato ≥ 90% e zero fatos sem evidência (absoluto). Estratégia,
 * estágio e interrupção conferidos caso a caso.
 */
describe('conjunto de referência do Context Engine (2.8)', () => {
  it('tem ao menos 30 casos (40 propostos)', () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(30);
  });

  it('acerto de suficiência ≥ 90% e zero fatos sem evidência', () => {
    let levelHits = 0;
    const misses: string[] = [];
    for (const c of EVAL_CASES) {
      const pkg = buildContextPackage(c.projection, EVAL_AS_OF);
      const evidenceErrors = validatePackageEvidence(pkg, c.projection);
      expect(evidenceErrors, `${c.name}: evidência`).toEqual([]);
      expect(
        pkg.facts.every((f) => f.evidence.length >= 1),
        c.name,
      ).toBe(true);
      expect(pkg.inferences, c.name).toEqual([]);
      if (pkg.sufficiency.level === c.expected.level) levelHits++;
      else {
        misses.push(
          `${c.name}: esperado ${c.expected.level}, obtido ${pkg.sufficiency.level} (score ${pkg.sufficiency.score})`,
        );
      }
    }
    const accuracy = levelHits / EVAL_CASES.length;
    expect(misses, `acerto ${(accuracy * 100).toFixed(1)}%`).toEqual([]);
    expect(accuracy).toBeGreaterThanOrEqual(0.9);
  });

  it.each(EVAL_CASES.map((c) => [c.name, c] as const))('caso: %s', (_name, c) => {
    const pkg = buildContextPackage(c.projection, EVAL_AS_OF);
    expect(pkg.sufficiency.level).toBe(c.expected.level);
    expect(pkg.strategy).toBe(c.expected.strategy);
    expect(pkg.stage).toBe(c.expected.stage);
    expect(pkg.interruption).toBe(c.expected.interruption);
    const kinds = pkg.facts.map((f) => f.kind);
    for (const required of c.expected.requiredFacts) expect(kinds).toContain(required);
    for (const forbidden of c.expected.forbiddenFacts) expect(kinds).not.toContain(forbidden);
  });
});
