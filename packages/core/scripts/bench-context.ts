/**
 * Benchmark da Etapa 2.8 (D-9): construção pura do ContextPackage com
 * contato de 1.000 e 10.000 eventos normais e lote sintético de 1.000
 * contatos com histórico típico. Números registrados em
 * docs/development/etapa-2-8.md — ordem de grandeza sintética, não promessa
 * sobre base de cliente. Uso: pnpm --filter @retorna/core bench:context
 */
import { buildContextPackage, type ContextProjection } from '../src/context';

const AS_OF = new Date('2026-12-12T12:00:00.000Z');
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function projection(eventCount: number, seed = 0): ContextProjection {
  return {
    contact: {
      id: uuid(1 + seed),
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
        id: uuid(2 + seed),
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
    events: Array.from({ length: eventCount }, (_, i) => ({
      id: uuid(1000 + seed * 100000 + i),
      type: i % 10 === 0 ? 'proposal' : 'message',
      direction: i % 2 === 0 ? ('inbound' as const) : ('outbound' as const),
      occurredAt: new Date(AS_OF.getTime() - (eventCount - i) * 3_600_000).toISOString(),
      dealId: null,
      hasSummary: i % 3 === 0,
      hasBody: false,
    })),
    observations: [],
  };
}

function bench(label: string, runs: number, fn: () => void): void {
  fn(); // aquecimento
  const start = performance.now();
  for (let i = 0; i < runs; i++) fn();
  const totalMs = performance.now() - start;
  console.info(
    `${label}: ${runs} execuções em ${totalMs.toFixed(1)} ms ` +
      `(média ${(totalMs / runs).toFixed(2)} ms/execução)`,
  );
}

const p1000 = projection(1000);
const p10000 = projection(10000);
bench('contato com 1.000 eventos', 50, () => buildContextPackage(p1000, AS_OF));
bench('contato com 10.000 eventos', 10, () => buildContextPackage(p10000, AS_OF));
const batch = Array.from({ length: 1000 }, (_, i) => projection(20, i + 1));
bench('lote de 1.000 contatos (20 eventos cada)', 3, () => {
  for (const p of batch) buildContextPackage(p, AS_OF);
});
const pkg = buildContextPackage(p10000, AS_OF);
console.info(
  `pacote com 10.000 eventos: timeline resumida ${pkg.timeline.length}/${pkg.timelineTotal}, ` +
    `${JSON.stringify(pkg).length} bytes de JSON`,
);
