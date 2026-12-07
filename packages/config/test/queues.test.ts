import { describe, expect, it } from 'vitest';
import { QUEUES } from '../src/queues';

describe('filas (packages/config)', () => {
  it('a fila de importação da Etapa 2 se chama retorna-import (§12.3)', () => {
    expect(QUEUES.import.name).toBe('retorna-import');
    expect(QUEUES.import.options.expireInSeconds).toBeGreaterThan(0);
    expect(QUEUES.import.options.retryLimit).toBeGreaterThanOrEqual(1);
  });

  it('nomes de fila são únicos', () => {
    const names = Object.values(QUEUES).map((q) => q.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
