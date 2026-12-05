import { expect } from 'vitest';

/** Drizzle envolve o erro do Postgres em `cause`; checa a mensagem original. */
export async function expectDbError(p: Promise<unknown>, pattern: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(err, 'era esperado um erro do banco').not.toBeNull();
  expect(err!.cause?.message ?? err!.message).toMatch(pattern);
}
