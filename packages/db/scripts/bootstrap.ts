/**
 * Cria/atualiza os papéis de banco. Executado UMA vez por ambiente por um
 * administrador (local: usuário postgres do Supabase/CI; nuvem: papel postgres
 * do projeto). É o único ponto que usa credencial administrativa.
 */
import pg from 'pg';
import { z } from 'zod';
import { loadEnv } from '@retorna/config';
import { ROLES } from '../src/roles';

const env = loadEnv(
  z.object({
    APP_ENV: z.enum(['local', 'test', 'staging', 'production']),
    DATABASE_URL_ADMIN: z.string().min(1),
    RETORNA_MIGRATOR_PASSWORD: z.string().min(12),
    RETORNA_APP_PASSWORD: z.string().min(12),
    RETORNA_WORKER_PASSWORD: z.string().min(12),
    RETORNA_MONITOR_PASSWORD: z.string().min(12),
  }),
);

const client = new pg.Client({ connectionString: env.DATABASE_URL_ADMIN });
await client.connect();

const roles: [string, string][] = [
  [ROLES.migrator, env.RETORNA_MIGRATOR_PASSWORD],
  [ROLES.app, env.RETORNA_APP_PASSWORD],
  [ROLES.worker, env.RETORNA_WORKER_PASSWORD],
  [ROLES.monitor, env.RETORNA_MONITOR_PASSWORD],
];

try {
  const db = (await client.query<{ db: string }>('select current_database() as db')).rows[0]!.db;
  for (const [role, password] of roles) {
    const ident = client.escapeIdentifier(role);
    // CREATE sem atributos privilegiados: os padrões do Postgres já são NOSUPERUSER,
    // NOBYPASSRLS, NOCREATEROLE, NOCREATEDB e NOREPLICATION. Declarar esses atributos
    // exige superusuário, que o admin do Supabase não é.
    await client.query(
      `do $$ begin
         if not exists (select from pg_roles where rolname = ${client.escapeLiteral(role)}) then
           create role ${ident};
         end if;
       end $$`,
    );
    await client.query(
      `alter role ${ident} with login noinherit password ${client.escapeLiteral(password)}`,
    );
    await client.query(`grant connect on database ${client.escapeIdentifier(db)} to ${ident}`);
  }

  // Verificação explícita: se um papel já existia com atributo privilegiado, falha
  // em vez de seguir silenciosamente.
  const { rows: unsafe } = await client.query<{ rolname: string }>(
    `select rolname from pg_roles
     where rolname = any($1)
       and (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolinherit)`,
    [roles.map(([r]) => r)],
  );
  if (unsafe.length > 0) {
    throw new Error(
      `Papéis com atributos inseguros: ${unsafe.map((r) => r.rolname).join(', ')}. Corrija manualmente com um superusuário.`,
    );
  }

  // Só o papel de migração cria schemas.
  await client.query(
    `grant create on database ${client.escapeIdentifier(db)} to ${client.escapeIdentifier(ROLES.migrator)}`,
  );
  await client.query('revoke create on schema public from public');

  // Extensões que exigem superusuário nascem aqui, no canal administrativo
  // (o migrador é NOSUPERUSER por desenho): pgsodium verifica as
  // assinaturas Ed25519 da exclusão D12 dentro de app.erase_contact(...).
  await client.query('create extension if not exists pgsodium');
  console.info(`Papéis prontos: ${roles.map(([r]) => r).join(', ')}`);
} finally {
  await client.end();
}
