import { describe, expect, it } from 'vitest';
import { hasAnyRetention, runRetentionSweep } from '../src/policy/retention';
import type { Database } from '@retorna/db';

/**
 * Retenção parametrizada (2.7c-4, PD-13 aberto): sem prazo configurado,
 * o varredor não toca no banco; prazo inválido falha antes de qualquer
 * efeito. O efeito real das funções SQL é provado na integração.
 */
const explodingDb = {
  execute: async () => {
    throw new Error('banco não deveria ser chamado');
  },
} as unknown as Database;

describe('runRetentionSweep', () => {
  it('sem nenhum prazo, não executa nada (fail-closed)', async () => {
    await expect(runRetentionSweep(explodingDb, {})).resolves.toEqual({
      erasureRequests: null,
      raw: null,
      inbound: null,
    });
    expect(hasAnyRetention(undefined)).toBe(false);
    expect(hasAnyRetention({})).toBe(false);
    expect(hasAnyRetention({ rawDays: 30 })).toBe(true);
  });

  it('prazo inválido ou abaixo do piso falha fechado antes de tocar no banco', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 29]) {
      await expect(runRetentionSweep(explodingDb, { rawDays: bad })).rejects.toThrow(/retention/);
    }
    await expect(runRetentionSweep(explodingDb, { erasureRequestsDays: 364 })).rejects.toThrow(
      /365/,
    );
    await expect(runRetentionSweep(explodingDb, { inboundDays: 6 })).rejects.toThrow(/retention/);
  });

  it('executa somente os expurgos configurados', async () => {
    const calls: string[] = [];
    const db = {
      execute: async (query: { queryChunks?: unknown[] }) => {
        calls.push(JSON.stringify(query.queryChunks ?? query));
        return { rows: [{ result: { deleted: 2, retentionDays: 7 } }] };
      },
    } as unknown as Database;
    const result = await runRetentionSweep(db, { inboundDays: 7 });
    expect(result.inbound).toEqual({ deleted: 2, retentionDays: 7 });
    expect(result.erasureRequests).toBeNull();
    expect(result.raw).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('purge_expired_inbound');
  });
});
