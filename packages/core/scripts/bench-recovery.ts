/**
 * Benchmark da Etapa 2.9 (parte pura): agregação de elegibilidade,
 * prioridade e ordenação de universos sintéticos de 1.000 (teto síncrono),
 * 5.000 e 10.000 contatos. O cálculo completo (banco + snapshots) é medido
 * em bench:recovery-full, não aqui.
 * Uso: pnpm --filter @retorna/core bench:recovery
 */
import { aggregateEligibility, compareCandidates, computePriority } from '../src/recovery/priority';
import type { EligibilityDecision } from '../src/policy/eligibility';

const AS_OF = new Date('2026-12-12T12:00:00.000Z');

function decision(i: number, eligible: boolean): EligibilityDecision {
  return {
    organizationId: 'org',
    contactId: `c-${i}`,
    contactChannelId: `ch-${i}`,
    channel: 'whatsapp',
    purpose: 'commercial_reactivation',
    result: eligible ? 'eligible' : 'ineligible',
    reason: eligible ? 'permission_granted' : 'no_evidence',
    evaluatedAt: AS_OF.toISOString(),
    rulesVersion: 'eligibility-v1',
  };
}

function run(size: number) {
  const scored: { contactId: string; eligibilityResult: string; priorityScore: number | null }[] =
    [];
  for (let i = 0; i < size; i++) {
    const eligible = i % 3 !== 0;
    const agg = aggregateEligibility([decision(i, eligible)], ['whatsapp', 'email']);
    if (agg.result !== 'eligible') {
      scored.push({ contactId: `c-${i}`, eligibilityResult: agg.result, priorityScore: null });
      continue;
    }
    const result = computePriority(
      {
        completenessScore: (i * 37) % 101,
        contextScore: (i * 53) % 101,
        lastFollowupAt: new Date(AS_OF.getTime() - (i % 400) * 86_400_000).toISOString(),
      },
      AS_OF,
    );
    scored.push({
      contactId: `c-${i}`,
      eligibilityResult: 'eligible',
      priorityScore: result.score,
    });
  }
  scored.sort(compareCandidates);
  const ms = performance.now() - start;
  console.info(
    `${size.toLocaleString('pt-BR')} contatos: ${ms.toFixed(1)} ms ` +
      `(${(ms / size).toFixed(3)} ms/contato, topo=${scored[0]!.priorityScore} pts)`,
  );
}

for (const size of [1_000, 5_000, 10_000]) run(size);
