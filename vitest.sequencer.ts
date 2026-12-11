import { BaseSequencer } from 'vitest/node';
import type { TestSpecification } from 'vitest/node';

/**
 * Sequenciador determinístico do projeto `integration` (PR #27, G-21/G-22).
 *
 * Por que existe: a ordem padrão do vitest (`BaseSequencer`) depende de
 * cache de execuções anteriores e, sem cache, do tamanho dos arquivos —
 * com empates resolvidos pela ordem de coleta do glob/readdir, que varia
 * por filesystem. Local e CI rodavam os arquivos em ordens diferentes, e
 * um teste do monitor (M7) lê estado global (`audit_log`) deixado por
 * outros arquivos — a ordem decidia o veredito (diagnóstico
 * `diagnostico-monitor-supabase-local-2026-12-09.md`).
 *
 * Regra (pura função do caminho, igual em qualquer máquina):
 * - `monitor-check.int.test.ts` roda PRIMEIRO: o monitor lê estado global
 *   e é o arquivo sensível a resíduo; no banco mais fresco ele vê o menor
 *   resíduo possível.
 * - Todo o resto em ordem alfabética (comparação por unidade de código,
 *   nunca `localeCompare`, cujo resultado depende de ICU/locale).
 *
 * A ordem por si só não corrige o resíduo (a F3 de `erasure.int.test.ts`
 * deixa a org com um job vazio para que o evento seja cobrível — ver o
 * comentário lá); ela só garante que local e CI rodem a mesma ordem.
 */
export class DeterministicSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => {
      const rank = (spec: TestSpecification): number =>
        spec.moduleId.endsWith('/monitor-check.int.test.ts') ? 0 : 1;
      const rankDiff = rank(a) - rank(b);
      if (rankDiff !== 0) return rankDiff;
      if (a.moduleId < b.moduleId) return -1;
      if (a.moduleId > b.moduleId) return 1;
      return 0;
    });
  }
}
