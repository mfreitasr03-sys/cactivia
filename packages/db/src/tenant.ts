import { sql } from 'drizzle-orm';
import type { Database } from './client';
import type { MemberRole } from './schema';

export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Banco ou transação aninhável (G-21/G-22): as leituras do monitor rodam
 * dentro da transação externa do executor e aninham como savepoint — o
 * `SET LOCAL` de `withTenant` sobrevive ao `RELEASE` (fechamento S1/S2).
 */
export type DbOrTx = Database | Tx;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

/** Usuário sem membership ativa na organização pedida. */
export class MembershipError extends Error {
  constructor() {
    super('Usuário sem acesso a esta organização');
    this.name = 'MembershipError';
  }
}

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new TenantContextError(`${field} ausente ou inválido`);
  }
}

async function setContext(tx: Tx, key: 'organization_id' | 'user_id', value: string) {
  await tx.execute(sql`select set_config(${`app.${key}`}, ${value}, true)`);
}

/**
 * FRONTEIRA: uso restrito por regra de lint (`no-restricted-imports`) ao worker e
 * aos fluxos de sistema listados em eslint.config.mjs. Não verifica membership.
 *
 * Executa `fn` numa transação com a organização ativa definida apenas para ela
 * (`set_config(..., true)`). Não existe organização padrão nem fallback:
 * sem um UUID válido, nada é executado. No banco, `app.current_organization_id()`
 * lança erro quando o contexto não foi definido.
 *
 * Uso direto: processos de sistema (worker). Requisições de usuário usam withMember().
 * `options.userId` só é necessário na criação de organização (antes de existir membership).
 */
export async function withTenant<T>(
  db: DbOrTx,
  organizationId: string,
  fn: (tx: Tx) => Promise<T>,
  options: { userId?: string } = {},
): Promise<T> {
  assertUuid(organizationId, 'organizationId');
  if (options.userId !== undefined) assertUuid(options.userId, 'userId');
  return db.transaction(async (tx) => {
    await setContext(tx, 'organization_id', organizationId);
    if (options.userId) await setContext(tx, 'user_id', options.userId);
    return fn(tx);
  });
}

/**
 * Contexto só de usuário, sem organização: permite ler as próprias memberships e
 * as organizações em que o usuário é membro (ex.: seletor de organização).
 * Tabelas de negócio continuam exigindo organização e falham neste contexto.
 */
export async function withUser<T>(
  db: Database,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  assertUuid(userId, 'userId');
  return db.transaction(async (tx) => {
    await setContext(tx, 'user_id', userId);
    return fn(tx);
  });
}

export interface MemberContext {
  organizationId: string;
  userId: string;
  role: MemberRole;
}

/**
 * Contexto de uma requisição de usuário: organização + usuário na transação e
 * verificação de membership ativa ANTES de executar `fn`. A organização vinda do
 * cliente nunca é confiada: é revalidada em toda transação.
 *
 * `FOR SHARE OF m, o`: a membership e a organização ficam travadas até o fim da
 * transação. Suspensão, remoção ou mudança de papel concorrentes aguardam a
 * operação terminar; operações iniciadas depois já as enxergam.
 *
 * `userId` deve vir de uma sessão verificada (PR 3 da Etapa 1). Esta função não
 * autentica ninguém.
 */
export async function withMember<T>(
  db: Database,
  ids: { organizationId: string; userId: string },
  fn: (tx: Tx, member: MemberContext) => Promise<T>,
): Promise<T> {
  return withTenant(
    db,
    ids.organizationId,
    async (tx) => {
      const { rows } = await tx.execute<{ role: MemberRole }>(
        sql`select m.role from app.memberships m
            join app.organizations o on o.id = m.organization_id
            where m.organization_id = ${ids.organizationId}
              and m.user_id = ${ids.userId}
              and m.status = 'active'
              and o.status = 'active'
            for share of m, o`,
      );
      const role = rows[0]?.role;
      if (!role) throw new MembershipError();
      return fn(tx, { organizationId: ids.organizationId, userId: ids.userId, role });
    },
    { userId: ids.userId },
  );
}
