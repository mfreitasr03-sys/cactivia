import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { runIdempotent } from '../src/idempotency';
import { urls } from './env';

const db = createDatabase(urls.worker, 'test-idempotency');
afterAll(() => db.$client.end());

const effect = (key: string) => async (tx: Parameters<Parameters<typeof runIdempotent>[3]>[0]) => {
  await tx.execute(sql`insert into ops.example_effects (key) values (${key})`);
  return { done: key };
};
const count = async (key: string) =>
  Number(
    (
      await db.execute<{ n: string }>(
        sql`select count(*) as n from ops.example_effects where key = ${key}`,
      )
    ).rows[0]!.n,
  );

describe('runIdempotent (chave persistida)', () => {
  it('executa uma vez e devolve o resultado gravado nas repetições', async () => {
    const key = `t:${randomUUID()}`;
    const first = await runIdempotent(db, 'test', key, effect(key));
    const second = await runIdempotent(db, 'test', key, effect(key));
    expect(first).toEqual({ status: 'executed', result: { done: key } });
    expect(second).toEqual({ status: 'duplicate', result: { done: key } });
    expect(await count(key)).toBe(1);
  });

  it('chamadas concorrentes com a mesma chave geram um único efeito', async () => {
    const key = `t:${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 8 }, () => runIdempotent(db, 'test', key, effect(key))),
    );
    expect(results.filter((r) => r.status === 'executed')).toHaveLength(1);
    expect(await count(key)).toBe(1);
  });

  it('a mesma chave em escopos diferentes são operações independentes', async () => {
    const key = `t:${randomUUID()}`;
    const a = await runIdempotent(db, 'escopo-a', key, effect(key));
    const b = await runIdempotent(db, 'escopo-b', key, effect(key));
    const aAgain = await runIdempotent(db, 'escopo-a', key, effect(key));
    expect([a.status, b.status, aAgain.status]).toEqual(['executed', 'executed', 'duplicate']);
    expect(await count(key)).toBe(2);
    const rows = await db.execute<{ scope: string }>(
      sql`select scope from ops.idempotency_keys where key = ${key} order by scope`,
    );
    expect(rows.rows.map((r) => r.scope)).toEqual(['escopo-a', 'escopo-b']);
  });

  it('falha no meio não grava a chave; a nova tentativa executa', async () => {
    const key = `t:${randomUUID()}`;
    await expect(
      runIdempotent(db, 'test', key, async (tx) => {
        await effect(key)(tx);
        throw new Error('queda simulada');
      }),
    ).rejects.toThrow('queda simulada');
    expect(await count(key)).toBe(0);
    expect((await runIdempotent(db, 'test', key, effect(key))).status).toBe('executed');
    expect(await count(key)).toBe(1);
  });
});
