import { describe, expect, it } from 'vitest';
import { LOCK_BATCH_SIZE, lockKeyBatches } from '../src/imports/consolidate';

/**
 * Batching da consolidação — loteamento das travas consultivas: lotes de
 * até 500 chaves (limite de parâmetros do Postgres) que são fatias
 * consecutivas da ordem global ordenada, sem reordenar, perder nem
 * duplicar chave — a ordem global é o que evita deadlock.
 */

function keys(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `email:user${String(i).padStart(6, '0')}@x.test`);
}

describe('lockKeyBatches', () => {
  it('sem chaves, nenhum lote (nenhuma query de travas)', () => {
    expect(lockKeyBatches([])).toEqual([]);
  });

  it('até o tamanho do lote, um lote só', () => {
    expect(lockKeyBatches(keys(1))).toHaveLength(1);
    const exact = lockKeyBatches(keys(LOCK_BATCH_SIZE));
    expect(exact).toHaveLength(1);
    expect(exact[0]).toHaveLength(LOCK_BATCH_SIZE);
  });

  it('acima do lote, fatias consecutivas de no máximo 500', () => {
    const batches = lockKeyBatches(keys(LOCK_BATCH_SIZE + 1));
    expect(batches.map((b) => b.length)).toEqual([LOCK_BATCH_SIZE, 1]);

    const big = lockKeyBatches(keys(100_000));
    expect(big).toHaveLength(200);
    expect(big.every((b) => b.length <= LOCK_BATCH_SIZE)).toBe(true);
  });

  it('preserva a ordem global: concatenar os lotes devolve a lista ordenada', () => {
    const sorted = keys(12_345);
    expect(lockKeyBatches(sorted).flat()).toEqual(sorted);
  });
});
