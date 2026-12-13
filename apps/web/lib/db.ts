import { createDatabase, type Database } from '@retorna/db';
import { getEnv } from './env';

const globalForDb = globalThis as unknown as { retornaWebDb?: Database };

/**
 * Pool único do papel retorna_app por processo (reaproveitado no hot reload).
 * Tetos explícitos (auditoria de altos): sem eles, uma rajada espera conexão
 * para sempre e uma query travada segura a tela; 30 s de statement é folga
 * larga para as rotas web (a importação pesada roda no worker, sem este teto).
 */
export function getDb(): Database {
  globalForDb.retornaWebDb ??= createDatabase(getEnv().DATABASE_URL_APP, 'retorna-web', {
    max: 10,
    connectionTimeoutMs: 5_000,
    idleTimeoutMs: 10_000,
    statementTimeoutMs: 30_000,
    idleInTransactionSessionTimeoutMs: 60_000,
    queryTimeoutMs: 35_000,
  });
  return globalForDb.retornaWebDb;
}
