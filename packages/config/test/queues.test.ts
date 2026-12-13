import { describe, expect, it } from 'vitest';
import { QUEUES } from '../src/queues';

describe('filas (packages/config)', () => {
  it('a fila de importação da Etapa 2 se chama retorna-import (§12.3)', () => {
    expect(QUEUES.import.name).toBe('retorna-import');
    expect(QUEUES.import.options.expireInSeconds).toBeGreaterThan(0);
    expect(QUEUES.import.options.retryLimit).toBeGreaterThanOrEqual(1);
    // Heartbeat do lease (Pacote B): batimento bem abaixo do lease de 900 s.
    expect(QUEUES.import.options.heartbeatSeconds).toBe(120);
    expect(QUEUES.import.options.heartbeatSeconds!).toBeLessThan(
      QUEUES.import.options.expireInSeconds,
    );
  });

  it('a fila do varredor B1 se chama retorna-file-purge-sweep (especificação §5.2)', () => {
    // Valores recomendados de D-B1-3 (§5.2); a decisão D-B1-3 continua pendente.
    expect(QUEUES.sweep.name).toBe('retorna-file-purge-sweep');
    expect(QUEUES.sweep.options.expireInSeconds).toBe(600);
    expect(QUEUES.sweep.options.retryLimit).toBe(1);
    expect(QUEUES.sweep.options.retryDelay).toBe(60);
    expect(QUEUES.sweep.options.retryBackoff).toBe(true);
  });

  it('a fila do executor assíncrono se chama retorna-erasure-async (2.7c-5, D-3)', () => {
    expect(QUEUES.erasureAsync.name).toBe('retorna-erasure-async');
    expect(QUEUES.erasureAsync.options.expireInSeconds).toBe(600);
    expect(QUEUES.erasureAsync.options.retryLimit).toBe(1);
    expect(QUEUES.erasureAsync.options.retryDelay).toBe(60);
    expect(QUEUES.erasureAsync.options.retryBackoff).toBe(true);
  });

  it('importação tem dead-letter própria, criada antes dela no migrate', () => {
    expect(QUEUES.import.options.deadLetter).toBe(QUEUES.importDeadLetter.name);
    expect(QUEUES.importDeadLetter.options.retryLimit).toBe(0);
    const names = Object.values(QUEUES).map((q) => q.name);
    expect(names.indexOf(QUEUES.importDeadLetter.name)).toBeLessThan(
      names.indexOf(QUEUES.import.name),
    );
  });

  it('nomes de fila são únicos', () => {
    const names = Object.values(QUEUES).map((q) => q.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
