import { createDatabase, type Database } from '@retorna/db';
import { getEnv } from './env';

const globalForDb = globalThis as unknown as { retornaWebDb?: Database };

/** Pool único do papel retorna_app por processo (reaproveitado no hot reload). */
export function getDb(): Database {
  globalForDb.retornaWebDb ??= createDatabase(getEnv().DATABASE_URL_APP, 'retorna-web');
  return globalForDb.retornaWebDb;
}
