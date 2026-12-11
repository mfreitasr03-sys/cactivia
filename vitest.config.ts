import { defineConfig } from 'vitest/config';
import { DeterministicSequencer } from './vitest.sequencer.ts';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: [
            'packages/*/test/**/*.test.ts',
            'apps/*/test/**/*.test.ts',
            'tools/**/*.test.ts',
          ],
          exclude: ['**/*.int.test.ts', '**/*.e2e.test.ts', '**/node_modules/**'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['packages/*/test/**/*.int.test.ts', 'apps/*/test/**/*.int.test.ts'],
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 60_000,
          // G-21/G-22 (PR #27): ordem determinística dos arquivos — ver
          // vitest.sequencer.ts. Sem ela, local e CI rodavam ordens
          // diferentes e a M7 decidia o veredito pela ordem.
          sequence: { sequencer: DeterministicSequencer },
          // R2-MÉDIO-1: limpa as tabelas do mecanismo de expurgo antes de
          // cada arquivo — sem reset, as intenções `pending` acumulam entre
          // execuções e famintam as intenções novas (teto de 100/tique).
          setupFiles: ['./packages/db/test/setup-purge-isolation.ts'],
        },
      },
      {
        // Fluxo real: servidor Next + Supabase local (workflow "Supabase local").
        test: {
          name: 'e2e',
          include: ['apps/*/test/e2e/**/*.e2e.test.ts'],
          fileParallelism: false,
          sequence: { concurrent: false },
          testTimeout: 60_000,
        },
      },
    ],
  },
});
