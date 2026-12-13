import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { TenantContextError, withTenant } from '../src/tenant';
import { urls } from './env';

const RLS_GUARD_SQL = `
  select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'app' and c.relkind in ('r','p')
    and not (c.relrowsecurity and c.relforcerowsecurity)
  order by 1`;

/** Drizzle envolve o erro do Postgres em `cause`; checa a mensagem original. */
async function expectDbError(p: Promise<unknown>, pattern: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(err, 'era esperado um erro do banco').not.toBeNull();
  expect(err!.cause?.message ?? err!.message).toMatch(pattern);
}

const migrator = new pg.Client({ connectionString: urls.migrator });
// Pool com 1 conexão: garante que testes de vazamento reutilizem a mesma sessão.
const app = createDatabase(urls.app, 'test-app');
app.$client.options.max = 1;

beforeAll(async () => {
  await migrator.connect();
  await migrator.query(`
    drop table if exists app.rls_probe, app.no_rls_probe;
    create table app.rls_probe (id serial primary key, organization_id uuid not null, v text);
    alter table app.rls_probe enable row level security;
    alter table app.rls_probe force row level security;
    create policy tenant_isolation on app.rls_probe
      using (organization_id = app.current_organization_id())
      with check (organization_id = app.current_organization_id());
    -- Default privileges amplos revogados (Pacote B): tabela nova nasce sem
    -- acesso; o probe concede explicitamente, como cada migration faz.
    grant select, insert, update, delete on app.rls_probe to retorna_app, retorna_worker;
    grant usage, select on sequence app.rls_probe_id_seq to retorna_app, retorna_worker;`);
});
afterAll(async () => {
  await migrator.query('drop table if exists app.rls_probe, app.no_rls_probe');
  await migrator.end();
  await app.$client.end();
});

describe('teste-guarda de RLS', () => {
  it('toda tabela do schema app tem RLS habilitado e forçado', async () => {
    const { rows } = await migrator.query(RLS_GUARD_SQL);
    expect(rows).toEqual([]);
  });

  it('detecta tabela sem RLS (o guarda não é vazio)', async () => {
    await migrator.query('create table app.no_rls_probe (id int)');
    const { rows } = await migrator.query(RLS_GUARD_SQL);
    expect(rows.map((r) => r.relname)).toEqual(['no_rls_probe']);
    await migrator.query('drop table app.no_rls_probe');
  });
});

describe('contexto de organização por transação', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();

  it('sem contexto, a consulta falha (sem organização padrão)', async () => {
    await expectDbError(
      app.execute(sql`select * from app.rls_probe`),
      /RETORNA_TENANT_CONTEXT_MISSING/,
    );
  });

  it('organizationId ausente ou inválido é rejeitado antes de tocar o banco', async () => {
    for (const bad of ['', 'abc', undefined as unknown as string]) {
      await expect(withTenant(app, bad, async () => 1)).rejects.toBeInstanceOf(TenantContextError);
    }
  });

  it('isola dados entre organizações para o papel de execução', async () => {
    await withTenant(app, orgA, (tx) =>
      tx.execute(sql`insert into app.rls_probe (organization_id, v) values (${orgA}, 'a')`),
    );
    const seenByB = await withTenant(app, orgB, (tx) =>
      tx.execute(sql`select * from app.rls_probe`),
    );
    expect(seenByB.rows).toHaveLength(0);
    const seenByA = await withTenant(app, orgA, (tx) =>
      tx.execute(sql`select v from app.rls_probe`),
    );
    expect(seenByA.rows).toEqual([{ v: 'a' }]);
  });

  it('impede gravar dados de outra organização', async () => {
    await expectDbError(
      withTenant(app, orgA, (tx) =>
        tx.execute(sql`insert into app.rls_probe (organization_id, v) values (${orgB}, 'x')`),
      ),
      /row-level security/,
    );
  });

  it('o contexto não vaza para a próxima transação da mesma conexão', async () => {
    await withTenant(app, orgA, async () => undefined);
    const { rows } = await app.execute<{ v: string | null }>(
      sql`select current_setting('app.organization_id', true) as v`,
    );
    expect(rows[0]?.v ?? '').toBe('');
  });
});
