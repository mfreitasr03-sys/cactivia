import { sql } from 'drizzle-orm';
import type { Database } from './client';
import type { Tx } from './tenant';

export type IdempotentResult<T> =
  { status: 'executed'; result: T } | { status: 'duplicate'; result: T | null };

/**
 * Executa `fn` no máximo uma vez por par (`scope`, `key`), na mesma transação em
 * que o par é persistido em ops.idempotency_keys.
 *
 * - `scope`: a operação (ex.: nome da fila ou do caso de uso). Estável e sem dados variáveis.
 * - `key`: a chave de negócio dentro do escopo (ex.: id da mensagem a enviar).
 *   A mesma `key` em outro `scope` é uma operação independente.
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
  scope: string,
  key: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<IdempotentResult<T>> {
  if (!key || !scope) throw new Error('Chave e escopo de idempotência são obrigatórios');
  return db.transaction(async (tx) => {
    const inserted = await tx.execute(
      sql`insert into ops.idempotency_keys (scope, key) values (${scope}, ${key})
          on conflict (scope, key) do nothing returning key`,
    );
    if (inserted.rows.length === 0) {
      const existing = await tx.execute<{ result: T | null }>(
        sql`select result from ops.idempotency_keys where scope = ${scope} and key = ${key}`,
      );
      return { status: 'duplicate', result: existing.rows[0]?.result ?? null };
    }
    const result = await fn(tx);
    await tx.execute(
      sql`update ops.idempotency_keys
          set result = ${JSON.stringify(result ?? null)}::jsonb, completed_at = now()
          where scope = ${scope} and key = ${key}`,
    );
    return { status: 'executed', result };
  });
}
