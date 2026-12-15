import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@retorna/db';
import { dbFailingQueries, failFirstQueryAfterAdvisoryLocks } from './db-proxy';

/**
 * SLOP-04d-3 — failFirstQueryAfterAdvisoryLocks: arma na aquisição de
 * advisory locks, ignora lotes adicionais de locks e falha uma única
 * vez na primeira consulta subsequente que não seja aquisição de lock.
 * Banco falso: só `execute`/`transaction`, pelo ponto de entrada
 * público do proxy — nenhuma consulta real.
 */

const LOCK_BATCH =
  "select pg_advisory_xact_lock(hashtext('import:' || k)) from unnest(array[$1]::text[]) with ordinality as t(k, ord) order by ord";

function fakeDb(executed: string[]): Database {
  const execute = async (query: unknown): Promise<{ rows: never[] }> => {
    executed.push(JSON.stringify(query));
    return { rows: [] };
  };
  return {
    execute,
    transaction: async (fn: (tx: { execute: typeof execute }) => Promise<unknown>) =>
      fn({ execute }),
  } as unknown as Database;
}

describe('failFirstQueryAfterAdvisoryLocks', () => {
  it('múltiplos lotes de locks antes da primeira consulta não-lock: falha uma única vez nela', async () => {
    const executed: string[] = [];
    const beforeFail = vi.fn(async () => undefined);
    const failing = dbFailingQueries(fakeDb(executed), [
      failFirstQueryAfterAdvisoryLocks('test_fail_after_locks', beforeFail),
    ]);
    const tx = failing.db as unknown as {
      transaction: (
        fn: (t: { execute: (q: unknown) => Promise<unknown> }) => Promise<void>,
      ) => Promise<void>;
    };
    await expect(
      tx.transaction(async (t) => {
        // Antes de armar, consulta comum passa.
        await t.execute({ sql: 'select id from app.import_jobs' });
        // Três lotes consecutivos de aquisição de locks: nenhum falha.
        await t.execute({ sql: LOCK_BATCH });
        await t.execute({ sql: LOCK_BATCH });
        await t.execute({ sql: LOCK_BATCH });
        // Primeira consulta não-lock após os locks: falha.
        await t.execute({ sql: 'select id from app.suppression_entries' });
      }),
    ).rejects.toThrow('test_fail_after_locks');
    expect(failing.failures()).toBe(1);
    expect(beforeFail).toHaveBeenCalledTimes(1);
    // A consulta que falhou não chegou ao banco; as anteriores, sim.
    expect(executed).toHaveLength(4);
    expect(executed.some((q) => q.includes('suppression_entries'))).toBe(false);
  });

  it('após disparar, consultas seguintes (lock ou não) passam', async () => {
    const executed: string[] = [];
    const failing = dbFailingQueries(fakeDb(executed), [
      failFirstQueryAfterAdvisoryLocks('test_fail_after_locks'),
    ]);
    const db = failing.db as unknown as { execute: (q: unknown) => Promise<unknown> };
    await db.execute({ sql: LOCK_BATCH });
    await expect(db.execute({ sql: 'select 1' })).rejects.toThrow('test_fail_after_locks');
    await db.execute({ sql: LOCK_BATCH });
    await db.execute({ sql: 'select 2' });
    expect(failing.failures()).toBe(1);
    expect(executed).toHaveLength(3);
  });

  it('sem aquisição de locks, nenhuma consulta falha', async () => {
    const executed: string[] = [];
    const failing = dbFailingQueries(fakeDb(executed), [
      failFirstQueryAfterAdvisoryLocks('test_fail_after_locks'),
    ]);
    const db = failing.db as unknown as { execute: (q: unknown) => Promise<unknown> };
    await db.execute({ sql: 'select 1' });
    await db.execute({ sql: 'update app.import_jobs set status = $1' });
    expect(failing.failures()).toBe(0);
    expect(executed).toHaveLength(2);
  });

  it('erro lançado não carrega SQLSTATE', async () => {
    const executed: string[] = [];
    const failing = dbFailingQueries(fakeDb(executed), [
      failFirstQueryAfterAdvisoryLocks('test_fail_after_locks'),
    ]);
    const db = failing.db as unknown as { execute: (q: unknown) => Promise<unknown> };
    await db.execute({ sql: LOCK_BATCH });
    const err = await db.execute({ sql: 'select 1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { code?: unknown }).code).toBeUndefined();
  });
});
