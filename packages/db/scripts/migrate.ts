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
    // Fila interna do timekeeper (Pacote B): nasce aqui, pelo migrador,
    // porque criar partição exige ser dono da tabela-mãe `job` — o worker,
    // com grants mínimos, não consegue criá-la no start e os tiques do
    // schedule nunca sairiam. Nome interno do pg-boss 12.
    if (!(await boss.getQueue('__pgboss__send-it'))) {
      await boss.createQueue('__pgboss__send-it');
    }
    // B1 (2.7c-3, §5.3 registro (a)): schedule do varredor, idempotente.
    // O cliente do migrate tem `schedule: false`, então o registro é SQL
    // puro e nenhum disparo ocorre no processo do migrate. A fila já existe
    // neste ponto (loop acima) — sem ela, `schedule` lançaria.
    await boss.schedule(QUEUES.sweep.name, '*/15 * * * *', {}, { tz: 'UTC', missed: 'once' });
    // 2.7c-5 (D-3): schedule do executor de exclusão assíncrona, idem.
    await boss.schedule(
      QUEUES.erasureAsync.name,
      '*/15 * * * *',
      {},
      {
        tz: 'UTC',
        missed: 'once',
      },
    );
    await boss.stop({ graceful: false, close: true });

    const s = `"${PGBOSS_SCHEMA}"`;
    const { worker, app } = { worker: `"${ROLES.worker}"`, app: `"${ROLES.app}"` };
    // Grants mínimos do pg-boss (auditoria Pacote B): antes, app tinha
    // SELECT/INSERT em TODAS as tabelas e worker DML completo, com default
    // privileges para tabelas futuras. Agora: revoga tudo e concede só o
    // enumerado abaixo. Exceção: default privileges do worker nas tabelas do
    // schema — partições de job e a fila interna do timekeeper nascem fora
    // do migrate (no start do worker) e ele precisa de DML nelas; a web não
    // tem default nenhum (fail-closed). CREATE no schema só do worker, para
    // essas partições; sem CREATE no schema app.
    // - app (web, só publica): SELECT em version/queue (start/send) e
    //   SELECT/INSERT em job/partições (send + leitura por PK).
    // - worker (consome/supervisiona/agenda): DML nas tabelas operacionais
    //   que o pg-boss usa (o timekeeper cria a fila interna no start); sem DELETE em queue nem INSERT/DELETE em version.
    //   Em version, UPDATE só nas colunas de claim dos passes (cron_on é o
    //   claim do timekeeper: sem ele nenhum tique de schedule sai — foi a
    //   causa dos timeouts B1 no CI; bam/flow/reindex/monitor_backoff são
    //   os claims irmãos). A coluna `version` segue só do migrador.
    await db.$client.query(`
      revoke all on all tables in schema ${s} from ${worker}, ${app};
      revoke all on all sequences in schema ${s} from ${worker}, ${app};
      revoke all on all functions in schema ${s} from ${worker}, ${app};
      alter default privileges in schema ${s}
        grant select, insert, update, delete on tables to ${worker};
      alter default privileges in schema ${s}
        revoke select, insert on tables from ${app};
      alter default privileges in schema ${s}
        revoke usage, select on sequences from ${worker}, ${app};
      alter default privileges in schema ${s}
        revoke execute on functions from public, ${worker}, ${app};
      grant usage on schema ${s} to ${worker}, ${app};
      grant create on schema ${s} to ${worker};
      grant select on ${s}.version, ${s}.queue to ${app}, ${worker};
      grant select, insert on ${s}.job to ${app};
      grant select, insert, update, delete on ${s}.job to ${worker};
      grant select, insert, update, delete on
        ${s}.schedule, ${s}.instance, ${s}.warning, ${s}.subscription,
        ${s}.job_dependency, ${s}.queue_stats, ${s}.bam
        to ${worker};
      grant insert, update on ${s}.queue to ${worker};
      grant usage, select on all sequences in schema ${s} to ${worker};
      -- SEM grant amplo em all tables (médio da auditoria da PR #52): ele
      -- anulava a enumeração acima e dava DML até em tabela futura do
      -- schema. Worker fica só com o enumerado + partições de job abaixo
      -- + default privileges (partição nova nasce com DML do worker).
      revoke insert, update, delete on ${s}.version from ${worker};
      grant update (cron_on, bam_on, flow_on, reindex_on, monitor_backoff_on)
        on ${s}.version to ${worker};
      revoke delete on ${s}.queue from ${worker};
    `);
    // Partições de job existentes (uma por fila) + funções auxiliares do
    // pg-boss (job_now etc.), enumeradas do catálogo neste migrate.
    const partitions = await db.$client.query<{ relname: string }>(
      `select c.relname from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1 and c.relkind = 'r' and starts_with(c.relname, 'job_')`,
      [PGBOSS_SCHEMA],
    );
    for (const { relname } of partitions.rows) {
      const t = `${s}."${relname.replaceAll('"', '""')}"`;
      await db.$client.query(
        relname.includes('__pgboss__')
          ? `grant select, insert, update, delete on ${t} to ${worker};
             revoke all on ${t} from ${app};`
          : `grant select, insert on ${t} to ${app};
             grant select, insert, update, delete on ${t} to ${worker};`,
      );
    }
    const functions = await db.$client.query<{ proname: string; args: string }>(
      `select p.proname, pg_get_function_identity_arguments(p.oid) as args
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = $1`,
      [PGBOSS_SCHEMA],
    );
    // Funções restritas (médio PR #52): runtime chama job_now e
    // job_table_format (worker+app) e create_queue só no start do
    // timekeeper do worker (fila interna __pgboss__send-it, idempotente —
    // CI provou: sem EXECUTE o worker não sobe). delete_queue e
    // job_table_run* são DDL só do migrador, sem EXECUTE para worker/app
    // nem via PUBLIC (default do Postgres para função nova).
    const runtimeFunctions = new Set(['job_now', 'job_table_format']);
    for (const fn of functions.rows) {
      const f = `${s}."${fn.proname.replaceAll('"', '""')}"(${fn.args})`;
      await db.$client.query(
        runtimeFunctions.has(fn.proname)
          ? `revoke execute on function ${f} from public;
             grant execute on function ${f} to ${worker}, ${app};`
          : fn.proname === 'create_queue'
            ? `revoke execute on function ${f} from public, ${app};
               grant execute on function ${f} to ${worker};`
            : `revoke execute on function ${f} from public, ${worker}, ${app};`,
      );
    }

    // G-21/G-22 (migration 0024): grants do papel de monitor sobre o schema
    // do pg-boss — SELECT por coluna (Adendo de Precisão, ponto 1). Vivem
    // aqui, e não na 0024, porque o schema `pgboss` só existe depois do
    // `boss.start()` acima; um GRANT na migration falharia em banco novo
    // com `schema "pgboss" does not exist` (verificado em 2026-12-08).
    // Reaplicados a cada `db:migrate` (GRANT é idempotente). Sem ALTER
    // DEFAULT PRIVILEGES: tabelas futuras do `pgboss` nascem sem acesso ao
    // monitor (fail-closed). Explicitamente NÃO concedidos: `job.data`,
    // `schedule.data/options`, `instance.workers/metrics/config/host/pid`,
    // `warning.message`.
    const monitor = `"${ROLES.monitor}"`;
    await db.$client.query(`
      grant usage on schema ${s} to ${monitor};
      grant select (name, state, id, created_on, completed_on, output) on ${s}.job to ${monitor};
      grant select (application_name, heartbeat_on, heartbeat_seconds, stopped_on) on ${s}.instance to ${monitor};
      grant select (name, cron, sent_on, last_job_id) on ${s}.schedule to ${monitor};
      grant select (type, created_on, data) on ${s}.warning to ${monitor};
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
