import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ROLES } from '../src/roles.js';
import { urls } from './env.js';

const clients: pg.Client[] = [];
async function connect(url: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  clients.push(c);
  return c;
}
afterAll(async () => Promise.all(clients.map((c) => c.end())));

describe('papéis de banco', () => {
  it.each([
    ['migrator', ROLES.migrator],
    ['app', ROLES.app],
    ['worker', ROLES.worker],
  ] as const)('%s: não é superusuário nem ignora RLS', async (key, role) => {
    const c = await connect(urls[key]);
    const { rows } = await c.query(
      `select current_user as who, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
       from pg_roles where rolname = current_user`,
    );
    expect(rows[0]).toEqual({
      who: role,
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
    });
  });

  it.each(['app', 'worker'] as const)('%s: não executa DDL nem assume outro papel', async (key) => {
    const c = await connect(urls[key]);
    await expect(c.query('create schema x_forbidden')).rejects.toThrow(/permission denied/);
    await expect(c.query('create table app.x_forbidden (id int)')).rejects.toThrow(
      /permission denied/,
    );
    await expect(c.query('create table public.x_forbidden (id int)')).rejects.toThrow(
      /permission denied/,
    );
    await expect(c.query(`set role ${ROLES.migrator}`)).rejects.toThrow(/permission denied/);
    await expect(
      c.query('alter table ops.idempotency_keys disable row level security'),
    ).rejects.toThrow(/must be owner|permission denied/);
  });
});
