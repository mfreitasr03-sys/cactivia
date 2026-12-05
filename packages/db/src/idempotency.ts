import { sql } from 'drizzle-orm';
import type { Database } from './client.js';
import type { Tx } from './tenant.js';

export type IdempotentResult<T> =
  { status: 'executed'; result: T } | { status: 'duplicate'; result: T | null };

/**
 * Executa `fn` no máximo uma vez por `key`, na mesma transação em que a chave é
 * persistida em ops.idempotency_keys.
 *
 * - Duplicata concluída: não executa `fn`; devolve o resultado gravado.
 * - Duplicata concorrente: o INSERT aguarda a outra transação; se ela confirmar,
 *   esta vira duplicata; se ela abortar, esta executa.
 * - Interrupção (queda do processo): a transação é desfeita, a chave não fica
 *   gravada e a próxima tentativa executa normalmente.
 *
 * Vale para efeitos no banco. Efeitos externos (envio a provedores) seguem o
 * envio em duas fases do ADR-011.
 */
export async function runIdempotent<T>(
  db: Database,
  key: string,
  scope: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<IdempotentResult<T>> {
  if (!key || !scope) throw new Error('Chave e escopo de idempotência são obrigatórios');
  return db.transaction(async (tx) => {
    const inserted = await tx.execute(
      sql`insert into ops.idempotency_keys (key, scope) values (${key}, ${scope})
          on conflict (key) do nothing returning key`,
    );
    if (inserted.rows.length === 0) {
      const existing = await tx.execute<{ result: T | null }>(
        sql`select result from ops.idempotency_keys where key = ${key}`,
      );
      return { status: 'duplicate', result: existing.rows[0]?.result ?? null };
    }
    const result = await fn(tx);
    await tx.execute(
      sql`update ops.idempotency_keys
          set result = ${JSON.stringify(result ?? null)}::jsonb, completed_at = now()
          where key = ${key}`,
    );
    return { status: 'executed', result };
  });
}
