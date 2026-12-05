/** Recria o banco do zero. Permitido apenas em APP_ENV=local|test. */
import pg from 'pg';
import { loadEnv, migratorEnvSchema } from '@retorna/core/config';
import { PGBOSS_SCHEMA } from '@retorna/core/jobs';
import { runMigrations } from './migrate.js';

const env = loadEnv(migratorEnvSchema);
if (env.APP_ENV !== 'local' && env.APP_ENV !== 'test') {
  console.error(`db:reset recusado em APP_ENV=${env.APP_ENV}`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: env.DATABASE_URL_MIGRATOR });
await client.connect();
await client.query(`drop schema if exists app, ops, ${PGBOSS_SCHEMA}, drizzle cascade`);
await client.end();
await runMigrations(env.DATABASE_URL_MIGRATOR);
console.info('Banco recriado.');
