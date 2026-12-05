import { sql } from 'drizzle-orm';
import type { Database } from './client.js';

export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

/**
 * Executa `fn` numa transação com a organização ativa definida apenas para ela
 * (`set_config(..., true)`). Não existe organização padrão nem fallback:
 * sem um UUID válido, nada é executado. No banco, `app.current_organization_id()`
 * lança erro quando o contexto não foi definido.
 *
 * A origem do organizationId (sessão autenticada + membership) é da Etapa 1.
 */
export async function withTenant<T>(
  db: Database,
  organizationId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (typeof organizationId !== 'string' || !UUID.test(organizationId)) {
    throw new TenantContextError('organizationId ausente ou inválido');
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.organization_id', ${organizationId}, true)`);
    return fn(tx);
  });
}
