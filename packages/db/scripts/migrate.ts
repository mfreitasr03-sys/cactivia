/**
 * Aplica migrações com o papel retorna_migrator (sem superusuário):
 * 1) migrações Drizzle (schemas app/ops, funções, grants);
 * 2) schema do pg-boss e criação das filas;
 * 3) grants dos papéis de execução sobre o schema do pg-boss.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { PgBoss } from 'pg-boss';
import { loadEnv, migratorEnvSchema, PGBOSS_SCHEMA, QUEUES } from '@retorna/config';
import { createDatabase } from '../src/client';
import { ROLES } from '../src/roles';

export async function runMigrations(connectionString: string): Promise<void> {
  const db = createDatabase(connectionString, 'retorna-migrate');
  try {
    const migrationsFolder = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '../migrations',
    );
    await migrate(db, { migrationsFolder });

    const boss = new PgBoss({
      connectionString,
      schema: PGBOSS_SCHEMA,
      migrate: true,
      createSchema: true,
      supervise: false,
      schedule: false,
      registerInstance: false,
    });
    boss.on('error', (e) => console.error('pg-boss (migrate):', e.message));
    await boss.start();
    for (const q of Object.values(QUEUES)) {
      if (!(await boss.getQueue(q.name))) await boss.createQueue(q.name, q.options);
      else await boss.updateQueue(q.name, q.options);
    }
    // B1 (2.7c-3, §5.3 registro (a)): schedule do varredor, idempotente.
    // O cliente do migrate tem `schedule: false`, então o registro é SQL
    // puro e nenhum disparo ocorre no processo do migrate. A fila já existe
    // neste ponto (loop acima) — sem ela, `schedule` lançaria.
    await boss.schedule(QUEUES.sweep.name, '*/15 * * * *', {}, { tz: 'UTC', missed: 'once' });
    await boss.stop({ graceful: false, close: true });

    const s = `"${PGBOSS_SCHEMA}"`;
    const { worker, app } = { worker: `"${ROLES.worker}"`, app: `"${ROLES.app}"` };
    await db.$client.query(`
      grant usage on schema ${s} to ${worker}, ${app};
      grant select, insert, update, delete on all tables in schema ${s} to ${worker};
      grant select, insert on all tables in schema ${s} to ${app};
      grant usage, select on all sequences in schema ${s} to ${worker}, ${app};
      grant execute on all functions in schema ${s} to ${worker}, ${app};
      alter default privileges in schema ${s} grant select, insert, update, delete on tables to ${worker};
      alter default privileges in schema ${s} grant select, insert on tables to ${app};
      alter default privileges in schema ${s} grant usage, select on sequences to ${worker}, ${app};
      alter default privileges in schema ${s} grant execute on functions to ${worker}, ${app};
    `);
  } finally {
    await db.$client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = loadEnv(migratorEnvSchema);
  await runMigrations(env.DATABASE_URL_MIGRATOR);
  console.info('Migrações aplicadas.');
}
