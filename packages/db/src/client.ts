import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Database = NodePgDatabase<typeof schema> & { $client: pg.Pool };

export type CreateDatabaseOptions = {
  /** Timeout por statement, em ms (statement_timeout da conexão). */
  statementTimeoutMs?: number;
  /** Backstop do servidor para transação ociosa, em ms. */
  idleInTransactionSessionTimeoutMs?: number;
  /** Timeout global de query do driver, em ms. */
  queryTimeoutMs?: number;
  /** Teto de conexões do pool (sem ele o pg usa 10 e espera sem prazo). */
  max?: number;
  /** Prazo para obter conexão do pool, em ms. */
  connectionTimeoutMs?: number;
  /** Fecha conexão ociosa após este prazo, em ms. */
  idleTimeoutMs?: number;
};

/**
 * Cria o pool de um papel de execução. Um pool por processo e por papel.
 *
 * Os timeouts vão NA CONEXÃO (options do Postgres), nunca via `SET` dentro
 * de uma transação: o advisory lock do monitor (G-21/G-22) precisa continuar
 * sendo a primeira instrução da transação (fechamento §1.1/§3 item 5).
 */
export function createDatabase(
  connectionString: string,
  applicationName: string,
  opts: CreateDatabaseOptions = {},
): Database {
  const options = [
    opts.statementTimeoutMs !== undefined
      ? `-c statement_timeout=${opts.statementTimeoutMs}`
      : null,
    opts.idleInTransactionSessionTimeoutMs !== undefined
      ? `-c idle_in_transaction_session_timeout=${opts.idleInTransactionSessionTimeoutMs}`
      : null,
  ]
    .filter((o): o is string => o !== null)
    .join(' ');
  const pool = new pg.Pool({
    connectionString,
    application_name: applicationName,
    ...(options ? { options } : {}),
    ...(opts.queryTimeoutMs !== undefined ? { query_timeout: opts.queryTimeoutMs } : {}),
    ...(opts.max !== undefined ? { max: opts.max } : {}),
    ...(opts.connectionTimeoutMs !== undefined
      ? { connectionTimeoutMillis: opts.connectionTimeoutMs }
      : {}),
    ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMillis: opts.idleTimeoutMs } : {}),
  });
  return drizzle(pool, { schema }) as Database;
}
