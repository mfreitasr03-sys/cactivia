import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema> & { $client: pg.Pool };

/** Cria o pool de um papel de execução. Um pool por processo e por papel. */
export function createDatabase(connectionString: string, applicationName: string): Database {
  const pool = new pg.Pool({ connectionString, application_name: applicationName });
  return drizzle(pool, { schema }) as Database;
}
