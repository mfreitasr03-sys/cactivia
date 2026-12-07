import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { withTenant, type Tx } from '../src/tenant';
import {
  insert,
  randomSha,
  seedCanonical,
  seedPolicy,
  type CanonicalSeed,
  type PolicySeed,
} from './canonical-seed';
import { expectDbError } from './db-error';
import { urls } from './env';

/**
 * Etapa 2, PR 2.5a: tabela import_declarations (docs/development/etapa-2.md §12.9)
 * e a política de inserção confirmada (espelha §10.2, sem a janela de
 * reautenticação, que é exclusiva do atestado).
 */

const app = createDatabase(urls.app, 'test-declarations-app');
const worker = createDatabase(urls.worker, 'test-declarations-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });

let A: CanonicalSeed;
let B: CanonicalSeed;
let PA: PolicySeed;
const users = {
  admin: randomUUID(),
  operator: randomUUID(),
  sales: randomUUID(),
  viewer: randomUUID(),
  suspended: randomUUID(),
};

async function createOrg(org: string, user: string) {
  await withTenant(
    app,
    org,
    async (tx) => {
      await tx.execute(sql`insert into app.organizations (id, name, timezone, created_by)
                           values (${org}, 'Org', 'America/Sao_Paulo', ${user})`);
      await tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role)
                           values (${org}, ${user}, ${user + '@x.test'}, 'owner')`);
    },
    { userId: user },
  );
}

const asApp = <T>(org: string, user: string, fn: (tx: Tx) => Promise<T>) =>
  withTenant(app, org, fn, { userId: user });
const asWorker = <T>(org: string, fn: (tx: Tx) => Promise<T>) => withTenant(worker, org, fn);
const rows = async <T>(p: Promise<unknown>) => ((await p) as { rows: T[] }).rows;

type Cols = Record<string, string | number | boolean | null | Buffer>;
/** Declaração válida de A (job com hash da semente de política), sobrescrevível. */
const decl = (o: Cols = {}) =>
  insert('import_declarations', {
    organization_id: A.org,
    import_job_id: PA.shaJob,
    file_sha256: PA.sha,
    mapping_profile_id: A.profile,
    column_map: '{"fields":{},"columns":{},"alertJustifications":{},"options":{}}',
    declared_by: A.user,
    declarant_role: 'owner',
    declaration_text_version: 'v1',
    declaration_text_sha256: 'b'.repeat(64),
    ...o,
  });

beforeAll(async () => {
  await migrator.connect();
  const [orgA, orgB, userA, userB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await createOrg(orgA, userA);
  await createOrg(orgB, userB);
  await asApp(orgA, userA, (tx) =>
    tx.execute(sql`insert into app.memberships (organization_id, user_id, email, role, status) values
      (${orgA}, ${users.admin}, 'admin@x.test', 'admin', 'active'),
      (${orgA}, ${users.operator}, 'op@x.test', 'operator', 'active'),
      (${orgA}, ${users.sales}, 'sales@x.test', 'sales', 'active'),
      (${orgA}, ${users.viewer}, 'viewer@x.test', 'viewer', 'active'),
      (${orgA}, ${users.suspended}, 'susp@x.test', 'admin', 'suspended')`),
  );
  A = await seedCanonical(app, worker, orgA, userA);
  B = await seedCanonical(app, worker, orgB, userB);
  PA = await seedPolicy(app, worker, A);
  await seedPolicy(app, worker, B);
});

afterAll(async () => {
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

describe('import_declarations — inserção válida', () => {
  it('owner declara e o registro é legível pela web e pelo worker', async () => {
    const id = (await rows<{ id: string }>(asApp(A.org, A.user, (tx) => tx.execute(decl()))))[0]!
      .id;
    const seen = await rows<{ id: string }>(
      asWorker(A.org, (tx) =>
        tx.execute(sql`select id from app.import_declarations where id = ${id}`),
      ),
    );
    expect(seen).toHaveLength(1);
  });

  it('admin e operator também declaram (papéis de importação, D6)', async () => {
    await asApp(A.org, users.admin, (tx) =>
      tx.execute(decl({ declared_by: users.admin, declarant_role: 'admin' })),
    );
    await asApp(A.org, users.operator, (tx) =>
      tx.execute(decl({ declared_by: users.operator, declarant_role: 'operator' })),
    );
  });

  it('sem perfil de mapeamento (mapeamento avulso) também é aceita', async () => {
    await asApp(A.org, A.user, (tx) => tx.execute(decl({ mapping_profile_id: null })));
  });
});

describe('import_declarations — política de inserção recusa', () => {
  it('sales e viewer não declaram', async () => {
    await expectDbError(
      asApp(A.org, users.sales, (tx) =>
        tx.execute(decl({ declared_by: users.sales, declarant_role: 'operator' })),
      ),
      /row-level security|permission denied/i,
    );
    await expectDbError(
      asApp(A.org, users.viewer, (tx) =>
        tx.execute(decl({ declared_by: users.viewer, declarant_role: 'operator' })),
      ),
      /row-level security|permission denied/i,
    );
  });

  it('membership suspenso não declara', async () => {
    await expectDbError(
      asApp(A.org, users.suspended, (tx) =>
        tx.execute(decl({ declared_by: users.suspended, declarant_role: 'admin' })),
      ),
      /row-level security|permission denied/i,
    );
  });

  it('declarante diferente do usuário da transação é recusado', async () => {
    await expectDbError(
      asApp(A.org, A.user, (tx) => tx.execute(decl({ declared_by: users.admin }))),
      /row-level security|permission denied/i,
    );
  });

  it('papel registrado divergente do papel efetivo é recusado', async () => {
    await expectDbError(
      asApp(A.org, A.user, (tx) => tx.execute(decl({ declarant_role: 'admin' }))),
      /row-level security|permission denied/i,
    );
  });

  it('declared_at diferente do horário do banco é recusado', async () => {
    await expectDbError(
      asApp(A.org, A.user, (tx) =>
        tx.execute(decl({ declared_at: '2020-01-01T00:00:00Z' } as Cols)),
      ),
      /row-level security|permission denied/i,
    );
  });

  it('o worker não insere declaração (sem grant e fora da política)', async () => {
    await expectDbError(
      asWorker(A.org, (tx) => tx.execute(decl())),
      /permission denied|row-level security/i,
    );
  });
});

describe('import_declarations — vínculos e formato', () => {
  it('hash divergente do job é recusado pela FK composta', async () => {
    await expectDbError(
      asApp(A.org, A.user, (tx) => tx.execute(decl({ file_sha256: randomSha() }))),
      /foreign key|violates/i,
    );
  });

  it('job de outra organização é recusado', async () => {
    await expectDbError(
      asApp(A.org, A.user, (tx) =>
        tx.execute(decl({ import_job_id: PA.shaJob, organization_id: B.org })),
      ),
      /row-level security|foreign key|violates/i,
    );
  });

  it('formatos inválidos são recusados (hash e papel)', async () => {
    await expectDbError(
      asApp(A.org, A.user, (tx) => tx.execute(decl({ file_sha256: 'xyz' }))),
      /check constraint|violates check/i,
    );
    await expectDbError(
      asApp(A.org, A.user, (tx) => tx.execute(decl({ declaration_text_sha256: 'z'.repeat(64) }))),
      /check constraint|violates check/i,
    );
    // Papel fora da lista: a política recusa antes (papel registrado ≠ papel efetivo);
    // o CHECK de domínio é a segunda barreira. Ambos os erros provam a recusa.
    await expectDbError(
      asApp(A.org, A.user, (tx) => tx.execute(decl({ declarant_role: 'sales' }))),
      /row-level security|check constraint|violates check/i,
    );
  });
});

describe('import_declarations — imutabilidade e isolamento', () => {
  it('UPDATE e DELETE são recusados para web e worker', async () => {
    const id = (await rows<{ id: string }>(asApp(A.org, A.user, (tx) => tx.execute(decl()))))[0]!
      .id;
    await expectDbError(
      asApp(A.org, A.user, (tx) =>
        tx.execute(
          sql`update app.import_declarations set declarant_role = 'admin' where id = ${id}`,
        ),
      ),
      /permission denied/i,
    );
    await expectDbError(
      asApp(A.org, A.user, (tx) =>
        tx.execute(sql`delete from app.import_declarations where id = ${id}`),
      ),
      /permission denied/i,
    );
    await expectDbError(
      asWorker(A.org, (tx) =>
        tx.execute(
          sql`update app.import_declarations set declarant_role = 'admin' where id = ${id}`,
        ),
      ),
      /permission denied/i,
    );
    await expectDbError(
      asWorker(A.org, (tx) =>
        tx.execute(sql`delete from app.import_declarations where id = ${id}`),
      ),
      /permission denied/i,
    );
  });

  it('organização B não lê declaração da organização A', async () => {
    const idA = (await rows<{ id: string }>(asApp(A.org, A.user, (tx) => tx.execute(decl()))))[0]!
      .id;
    const seen = await rows<{ id: string }>(
      asWorker(B.org, (tx) =>
        tx.execute(sql`select id from app.import_declarations where id = ${idA}`),
      ),
    );
    expect(seen).toHaveLength(0);
    const seenWeb = await rows<{ id: string }>(
      asApp(B.org, B.user, (tx) =>
        tx.execute(sql`select id from app.import_declarations where id = ${idA}`),
      ),
    );
    expect(seenWeb).toHaveLength(0);
  });

  it('privilégios efetivos no catálogo: web SELECT+INSERT, worker só SELECT', async () => {
    const r = await migrator.query<{ grantee: string; privilege_type: string }>(
      `select grantee, privilege_type from information_schema.role_table_grants
        where table_schema = 'app' and table_name = 'import_declarations'
          and grantee in ('retorna_app', 'retorna_worker')
        order by grantee, privilege_type`,
    );
    expect(r.rows).toEqual([
      { grantee: 'retorna_app', privilege_type: 'INSERT' },
      { grantee: 'retorna_app', privilege_type: 'SELECT' },
      { grantee: 'retorna_worker', privilege_type: 'SELECT' },
    ]);
  });
});
