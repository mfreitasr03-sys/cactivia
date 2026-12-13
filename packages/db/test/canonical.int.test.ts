import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client';
import { IMPORT_FILE_PART_MAX_BYTES } from '../src/schema';
import { withTenant, type Tx } from '../src/tenant';
import { insert, nextInt, seedCanonical, uniqueEmail, type CanonicalSeed } from './canonical-seed';
import { expectDbError } from './db-error';
import { urls } from './env';

/**
 * Etapa 2, PR 2.2: integridade do esquema de importação e canônico.
 * FKs compostas, somente inserção, privilégios mínimos, unicidades, CHECKs,
 * anti-forjamento, SET NULL por coluna e reprodutibilidade das FKs manuais.
 */

const app = createDatabase(urls.app, 'test-canonical-app');
const worker = createDatabase(urls.worker, 'test-canonical-worker');
const migrator = new pg.Client({ connectionString: urls.migrator });

// Teto de 64 partes por arquivo (Pacote B): part_number sequencial válido,
// não mais inteiro aleatório gigante.
let partSeq = 10; // seed já usa a parte 1
const nextPart = () => ++partSeq;

const TABLES = [
  'data_sources',
  'mapping_profiles',
  'import_jobs',
  'import_files',
  'import_rows',
  'external_refs',
  'companies',
  'contacts',
  'contact_channels',
  'deals',
  'timeline_events',
  'field_observations',
] as const;
const APPEND_ONLY = ['timeline_events', 'field_observations'] as const;

let A: CanonicalSeed;
let B: CanonicalSeed;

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

const asApp = <T>(s: CanonicalSeed, fn: (tx: Tx) => Promise<T>) =>
  withTenant(app, s.org, fn, { userId: s.user });
const asWorker = <T>(s: CanonicalSeed, fn: (tx: Tx) => Promise<T>) => withTenant(worker, s.org, fn);
const rows = async <T>(p: Promise<unknown>) => ((await p) as { rows: T[] }).rows;

/** Remoção pelo papel de migração (dono), só para simular expurgo/exclusão nos testes. */
async function ownerDelete(org: string, table: string, id: string) {
  await migrator.query('begin');
  try {
    await migrator.query(`select set_config('app.organization_id', $1, true)`, [org]);
    const r = await migrator.query(`delete from app.${table} where id = $1`, [id]);
    expect(r.rowCount).toBe(1);
    await migrator.query('commit');
  } catch (e) {
    await migrator.query('rollback');
    throw e;
  }
}

beforeAll(async () => {
  await migrator.connect();
  const [orgA, orgB, userA, userB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await createOrg(orgA, userA);
  await createOrg(orgB, userB);
  A = await seedCanonical(app, worker, orgA, userA);
  B = await seedCanonical(app, worker, orgB, userB);
});

afterAll(async () => {
  await migrator.end();
  await app.$client.end();
  await worker.$client.end();
});

/** Valores mínimos válidos por tabela, com os pais de `s`; `o` sobrescreve colunas. */
const base: Record<string, (s: CanonicalSeed) => Record<string, string | number | null | Buffer>> =
  {
    mapping_profiles: (s) => ({
      data_source_id: s.dataSource,
      kind: 'contacts',
      name: randomUUID(),
    }),
    import_jobs: (s) => ({ data_source_id: s.dataSource, kind: 'contacts', created_by: s.user }),
    import_files: (s) => ({
      import_job_id: s.job,
      part_number: nextPart(),
      content: Buffer.from('x'),
      byte_size: 1,
    }),
    import_rows: (s) => ({ import_job_id: s.job, row_number: nextInt(), raw: '{}' }),
    external_refs: (s) => ({
      data_source_id: s.dataSource,
      entity_type: 'contact',
      external_id: randomUUID(),
      contact_id: s.contact,
    }),
    contacts: () => ({ universe: 'lead' }),
    contact_channels: (s) => ({
      contact_id: s.contact,
      channel: 'email',
      value_normalized: uniqueEmail(),
    }),
    deals: (s) => ({ contact_id: s.contact }),
    timeline_events: (s) => ({
      contact_id: s.contact,
      type: 'note',
      occurred_at: '2026-01-01T00:00:00Z',
      source: 'csv',
      dedup_key: randomUUID(),
    }),
    field_observations: (s) => ({ contact_id: s.contact, field: 'full_name', source: 'csv' }),
  };
const WEB_TABLES = new Set(['mapping_profiles', 'import_jobs', 'import_files']);

function stmt(table: string, s: CanonicalSeed, o: Record<string, string | number | null> = {}) {
  return insert(table, { organization_id: s.org, ...base[table]!(s), ...o });
}
const exec = (table: string, s: CanonicalSeed, q: SQL) =>
  WEB_TABLES.has(table) ? asApp(s, (tx) => tx.execute(q)) : asWorker(s, (tx) => tx.execute(q));

describe('FKs compostas: nenhuma relação aponta para outra organização', () => {
  it('controle: inserções válidas na própria organização', async () => {
    for (const table of Object.keys(base)) await exec(table, A, stmt(table, A));
  });

  const cases: [string, string, (b: CanonicalSeed) => Record<string, string | null>][] = [
    ['mapping_profiles', 'data_source_id', (b) => ({ data_source_id: b.dataSource })],
    ['import_jobs', 'data_source_id', (b) => ({ data_source_id: b.dataSource })],
    ['import_jobs', 'mapping_profile_id', (b) => ({ mapping_profile_id: b.profile })],
    ['import_files', 'import_job_id', (b) => ({ import_job_id: b.job })],
    ['import_rows', 'import_job_id', (b) => ({ import_job_id: b.job })],
    ['import_rows', 'contact_id', (b) => ({ contact_id: b.contact })],
    ['import_rows', 'company_id', (b) => ({ company_id: b.company })],
    ['import_rows', 'deal_id', (b) => ({ deal_id: b.deal })],
    ['external_refs', 'data_source_id', (b) => ({ data_source_id: b.dataSource })],
    ['external_refs', 'contact_id', (b) => ({ contact_id: b.contact })],
    [
      'external_refs',
      'company_id',
      (b) => ({ entity_type: 'company', contact_id: null, company_id: b.company }),
    ],
    [
      'external_refs',
      'deal_id',
      (b) => ({ entity_type: 'deal', contact_id: null, deal_id: b.deal }),
    ],
    ['contacts', 'company_id', (b) => ({ company_id: b.company })],
    ['contact_channels', 'contact_id', (b) => ({ contact_id: b.contact })],
    ['deals', 'contact_id', (b) => ({ contact_id: b.contact })],
    ['deals', 'company_id', (b) => ({ company_id: b.company })],
    ['timeline_events', 'contact_id', (b) => ({ contact_id: b.contact })],
    ['timeline_events', 'deal_id', (b) => ({ deal_id: b.deal })],
    ['timeline_events', 'import_job_id', (b) => ({ import_job_id: b.job })],
    ['timeline_events', 'import_row_id', (b) => ({ import_row_id: b.row })],
    ['field_observations', 'contact_id', (b) => ({ contact_id: b.contact })],
    ['field_observations', 'company_id', (b) => ({ contact_id: null, company_id: b.company })],
    ['field_observations', 'deal_id', (b) => ({ contact_id: null, deal_id: b.deal })],
    ['field_observations', 'import_job_id', (b) => ({ import_job_id: b.job })],
    ['field_observations', 'import_row_id', (b) => ({ import_row_id: b.row })],
  ];
  it.each(cases)('%s.%s → registro da outra organização é recusado', async (table, _col, o) => {
    await expectDbError(exec(table, A, stmt(table, A, o(B))), /foreign key constraint/);
  });
});

describe('RLS para o worker nas tabelas canônicas', () => {
  it('não lê nem grava dados de outra organização', async () => {
    for (const t of TABLES) {
      const r = await rows<{ n: number }>(
        asWorker(A, (tx) =>
          tx.execute(sql`select count(*)::int as n from ${sql.raw('app.' + t)}
                         where organization_id = ${B.org}`),
        ),
      );
      expect(r[0]!.n, t).toBe(0);
    }
    for (const t of Object.keys(base).filter((t) => !WEB_TABLES.has(t))) {
      await expectDbError(
        asWorker(A, (tx) => tx.execute(stmt(t, B))),
        /row-level security/,
      );
    }
  });
});

describe('somente inserção em timeline_events e field_observations', () => {
  it.each(APPEND_ONLY)('%s: UPDATE e DELETE recusados para web e worker', async (t) => {
    const id = t === 'timeline_events' ? A.event : A.observation;
    for (const run of [asApp, asWorker]) {
      for (const q of [
        sql`update ${sql.raw('app.' + t)} set source = 'x' where id = ${id}`,
        sql`delete from ${sql.raw('app.' + t)} where id = ${id}`,
      ]) {
        await expectDbError(
          run(A, (tx) => tx.execute(q)),
          /permission denied/,
        );
      }
    }
  });

  it('políticas: SELECT/INSERT + DELETE estreito só do migrator (2.7c-5)', async () => {
    const { rows: r } = await migrator.query<{
      tablename: string;
      cmd: string;
      roles: string;
    }>(
      `select tablename, cmd, roles from pg_policies where schemaname = 'app'
       and tablename = any($1) order by 1, 2`,
      [APPEND_ONLY],
    );
    for (const t of APPEND_ONLY) {
      const policies = r.filter((p) => p.tablename === t);
      // timeline_events ganha SELECT/UPDATE estreitos de retenção do
      // migrador (0032, só sob GUC sentinela da função controlada).
      expect(policies.map((p) => p.cmd)).toEqual(
        t === 'timeline_events'
          ? ['DELETE', 'INSERT', 'SELECT', 'SELECT', 'UPDATE']
          : ['DELETE', 'INSERT', 'SELECT'],
      );
      // A única policy de DELETE é a da fase records da exclusão
      // assíncrona: TO retorna_migrator (dono das funções controladas).
      // Web/worker seguem sem DELETE (grant e policy).
      expect(policies.find((p) => p.cmd === 'DELETE')!.roles).toEqual('{retorna_migrator}');
    }
  });
});

describe('privilégios mínimos', () => {
  const INSERT: Record<string, readonly string[]> = {
    retorna_app: ['data_sources', 'mapping_profiles', 'import_jobs', 'import_files'],
    retorna_worker: [
      'import_rows',
      'companies',
      'contacts',
      'contact_channels',
      'deals',
      'external_refs',
      'timeline_events',
      'field_observations',
    ],
  };
  const ALL = '*';
  const UPDATE: Record<string, Record<string, readonly string[]>> = {
    retorna_app: {
      data_sources: ['config', 'name', 'updated_at'],
      mapping_profiles: ['column_map', 'name', 'updated_at'],
      // PR 2.7c-1 (0019): a web NÃO atualiza deals/companies — desvínculo,
      // sanitização e marca vivem dentro de app.erase_contact(...).
      // PR 2.5b (migration 0012): + as três colunas que a web grava na finalização.
      import_jobs: ['byte_size', 'file_sha256', 'row_count', 'status', 'updated_at'],
    },
    retorna_worker: {
      import_jobs: ['completed_at', 'row_count', 'stats', 'status', 'updated_at'],
      import_rows: [ALL],
      companies: [ALL],
      contacts: [ALL],
      contact_channels: [ALL],
      // PR 2.7c-1 (0017): worker sem a coluna da marca D12.
      deals: [
        'amount',
        'closed_at',
        'company_id',
        'contact_id',
        'currency',
        'loss_reason_code',
        'loss_reason_raw',
        'opened_at',
        'product_names',
        'raw',
        'stage',
        'status',
        'title',
        'updated_at',
      ],
    },
  };

  it.each(['retorna_app', 'retorna_worker'])('%s: matriz exata de privilégios', async (role) => {
    for (const t of TABLES) {
      const q = await migrator.query<Record<string, boolean>>(
        `select has_table_privilege($1, $2, 'SELECT') as sel,
                has_table_privilege($1, $2, 'INSERT') as ins,
                has_table_privilege($1, $2, 'DELETE') as del,
                has_table_privilege($1, $2, 'TRUNCATE') as trunc`,
        [role, `app.${t}`],
      );
      const p = q.rows[0]!;
      expect(p.sel, `${role} SELECT ${t}`).toBe(true);
      expect(p.ins, `${role} INSERT ${t}`).toBe(INSERT[role]!.includes(t));
      // PR 2.7c-1 (0019): NENHUM papel de aplicação tem DELETE — a exclusão
      // D12 é executada pela função app.erase_contact(...) (dono: migrador).
      const DELETE: Record<string, readonly string[]> = {
        retorna_app: [],
        retorna_worker: [],
      };
      expect(p.del, `${role} DELETE ${t}`).toBe(DELETE[role]!.includes(t));
      expect(p.trunc, `${role} TRUNCATE ${t}`).toBe(false);

      const cols = await migrator.query<{ column_name: string; upd: boolean }>(
        `select column_name, has_column_privilege($1, $2, column_name, 'UPDATE') as upd
         from information_schema.columns where table_schema = 'app' and table_name = $3
         order by column_name`,
        [role, `app.${t}`, t],
      );
      const updatable = cols.rows.filter((c) => c.upd).map((c) => c.column_name);
      const expected = UPDATE[role]![t] ?? [];
      expect(updatable, `${role} UPDATE ${t}`).toEqual(
        expected[0] === ALL ? cols.rows.map((c) => c.column_name) : expected,
      );
    }
  });

  it('na prática: a web não altera estatísticas do job; o worker não cria fontes', async () => {
    await expectDbError(
      asApp(A, (tx) =>
        tx.execute(sql`update app.import_jobs set stats = '{}' where id = ${A.job}`),
      ),
      /permission denied/,
    );
    await expectDbError(
      asWorker(A, (tx) =>
        tx.execute(
          insert('data_sources', {
            organization_id: A.org,
            type: 'csv',
            name: randomUUID(),
            created_by: A.user,
          }),
        ),
      ),
      /permission denied/,
    );
  });
});

describe('anti-forjamento de created_by', () => {
  it.each(['data_sources', 'import_jobs'])('%s exige o usuário da transação', async (t) => {
    const cols: Record<string, string> =
      t === 'data_sources'
        ? { type: 'csv', name: randomUUID() }
        : { data_source_id: A.dataSource, kind: 'contacts' };
    await expectDbError(
      asApp(A, (tx) =>
        tx.execute(insert(t, { organization_id: A.org, ...cols, created_by: randomUUID() })),
      ),
      /row-level security/,
    );
    await asApp(A, (tx) =>
      tx.execute(insert(t, { organization_id: A.org, ...cols, created_by: A.user })),
    );
  });
});

describe('unicidades por organização', () => {
  it('canal: mesmo valor aceito em outra organização, recusado na mesma', async () => {
    const ch = (s: CanonicalSeed) =>
      insert('contact_channels', {
        organization_id: s.org,
        contact_id: s.contact,
        channel: 'email',
        value_normalized: B.email,
      });
    await asWorker(A, (tx) => tx.execute(ch(A)));
    await expectDbError(
      asWorker(A, (tx) => tx.execute(ch(A))),
      /contact_channels_org_value/,
    );
  });

  it('external_refs: mesmo id externo aceito em outra fonte, recusado na mesma', async () => {
    const other = await rows<{ id: string }>(
      asApp(A, (tx) =>
        tx.execute(
          insert('data_sources', {
            organization_id: A.org,
            type: 'csv',
            name: randomUUID(),
            created_by: A.user,
          }),
        ),
      ),
    );
    const ref = (ds: string) =>
      insert('external_refs', {
        organization_id: A.org,
        data_source_id: ds,
        entity_type: 'contact',
        external_id: 'CRM-123',
        contact_id: A.contact,
      });
    await asWorker(A, (tx) => tx.execute(ref(A.dataSource)));
    await asWorker(A, (tx) => tx.execute(ref(other[0]!.id)));
    await expectDbError(
      asWorker(A, (tx) => tx.execute(ref(A.dataSource))),
      /external_refs_source_key/,
    );
  });

  it('dedup_key do evento e (job, linha) do staging', async () => {
    const key = randomUUID();
    await asWorker(A, (tx) => tx.execute(stmt('timeline_events', A, { dedup_key: key })));
    await expectDbError(
      asWorker(A, (tx) => tx.execute(stmt('timeline_events', A, { dedup_key: key }))),
      /timeline_events_dedup/,
    );
    await expectDbError(
      asWorker(A, (tx) => tx.execute(stmt('import_rows', A, { row_number: A.rowNumber }))),
      /import_rows_job_row/,
    );
  });

  it('empresa: CNPJ único; mesmo nome com CNPJ diferente é aceito', async () => {
    const co = (doc: string) =>
      insert('companies', {
        organization_id: A.org,
        name: 'Homônima',
        name_normalized: 'homonima',
        document: doc,
      });
    await asWorker(A, (tx) => tx.execute(co('11222333000181')));
    await asWorker(A, (tx) => tx.execute(co('44555666000110')));
    await expectDbError(
      asWorker(A, (tx) => tx.execute(co('11222333000181'))),
      /companies_org_document/,
    );
  });
});

describe('CHECKs', () => {
  const MAX = IMPORT_FILE_PART_MAX_BYTES;
  const part = (content: Buffer, size = content.length) =>
    asApp(A, (tx) =>
      tx.execute(
        insert('import_files', {
          organization_id: A.org,
          import_job_id: A.job,
          part_number: nextPart(),
          content,
          byte_size: size,
        }),
      ),
    );

  it('parte do arquivo: 4 MiB aceita; 4 MiB + 1 byte e tamanho divergente recusados', async () => {
    await part(Buffer.alloc(MAX, 1));
    await expectDbError(part(Buffer.alloc(MAX + 1, 1)), /import_files_part_size/);
    await expectDbError(part(Buffer.from('abc'), 4), /import_files_size_matches/);
  });

  it.each([
    [
      'e-mail com maiúsculas',
      'contact_channels',
      { value_normalized: 'Ana@Exemplo.test' },
      'contact_channels_format',
    ],
    [
      'telefone fora do E.164',
      'contact_channels',
      { channel: 'phone', value_normalized: '21999990000' },
      'contact_channels_format',
    ],
    ['canal desconhecido', 'contact_channels', { channel: 'sms' }, 'contact_channels_channel'],
    ['valor sem moeda', 'deals', { amount: '100.00' }, 'deals_currency_required'],
    ['moeda inválida', 'deals', { amount: '100.00', currency: 'brl' }, 'deals_currency_format'],
    ['negócio sem contato e sem empresa', 'deals', { contact_id: null }, 'deals_owner'],
    ['status de negócio inválido', 'deals', { status: 'paused' }, 'deals_status'],
    ['universo inválido', 'contacts', { universe: 'partner' }, 'contacts_universe'],
    ['tipo de evento inválido', 'timeline_events', { type: 'visit' }, 'timeline_events_type'],
    [
      'sensibilidade inválida',
      'timeline_events',
      { sensitivity: 'secret' },
      'timeline_events_sensitivity',
    ],
    [
      'linha de origem sem job',
      'timeline_events',
      { source_row_number: 3 },
      'timeline_events_row_origin',
    ],
    [
      'observação com duas entidades',
      'field_observations',
      { company_id: 'COMPANY' },
      'field_observations_one_entity',
    ],
    [
      'referência externa incoerente',
      'external_refs',
      { entity_type: 'deal' },
      'external_refs_entity',
    ],
    ['status de linha inválido', 'import_rows', { status: 'done' }, 'import_rows_status'],
    ['sha256 inválido', 'import_jobs', { file_sha256: 'xyz' }, 'import_jobs_sha256'],
    ['job na fila sem sha256', 'import_jobs', { status: 'queued' }, 'import_jobs_sha_after_upload'],
  ] as const)('%s', async (_name, table, o, constraint) => {
    const over = Object.fromEntries(
      Object.entries(o).map(([k, v]) => [k, v === 'COMPANY' ? A.company : v]),
    );
    await expectDbError(
      exec(table, A, stmt(table, A, over)),
      new RegExp(`check constraint "${constraint}"`),
    );
  });

  it('direção do evento: NULL e valores válidos aceitos; inválida recusada', async () => {
    for (const [type, direction] of [
      ['note', null],
      ['meeting', null],
      ['stage_change', null],
      ['purchase', null],
      ['call', 'inbound'],
      ['email', 'outbound'],
    ] as const) {
      const r = await rows<{ direction: string | null }>(
        asWorker(A, async (tx) => {
          const ins = (await tx.execute(
            stmt('timeline_events', A, { type, direction }),
          )) as unknown as {
            rows: { id: string }[];
          };
          return tx.execute(
            sql`select direction from app.timeline_events where id = ${ins.rows[0]!.id}`,
          );
        }),
      );
      expect(r[0]!.direction, `${type}/${direction}`).toBe(direction);
    }
    await expectDbError(
      asWorker(A, (tx) => tx.execute(stmt('timeline_events', A, { direction: 'internal' }))),
      /check constraint "timeline_events_direction"/,
    );
  });

  it('status do negócio: NULL sem padrão e valores válidos aceitos; inválido recusado', async () => {
    const created = await rows<{ status: string | null }>(
      asWorker(A, async (tx) => {
        const ins = (await tx.execute(stmt('deals', A))) as unknown as {
          rows: { id: string }[];
        };
        return tx.execute(sql`select status from app.deals where id = ${ins.rows[0]!.id}`);
      }),
    );
    expect(created[0]!.status).toBeNull(); // origem sem status: nada é assumido
    for (const status of ['open', 'won', 'lost']) {
      await asWorker(A, (tx) => tx.execute(stmt('deals', A, { status })));
    }
    await expectDbError(
      asWorker(A, (tx) => tx.execute(stmt('deals', A, { status: 'paused' }))),
      /check constraint "deals_status"/,
    );
  });

  it('valor com moeda explícita é aceito', async () => {
    await asWorker(A, (tx) => tx.execute(stmt('deals', A, { amount: '1500.00', currency: 'BRL' })));
  });
});

describe('import_rows: ON DELETE SET NULL por coluna', () => {
  async function stagedRow() {
    return asWorker(A, async (tx) => {
      const ins = async (q: SQL) =>
        ((await tx.execute(q)) as { rows: { id: string }[] }).rows[0]!.id;
      const company = await ins(
        insert('companies', { organization_id: A.org, name: 'X', name_normalized: 'x' }),
      );
      const contact = await ins(insert('contacts', { organization_id: A.org, universe: 'lead' }));
      const dealCompany = await ins(
        insert('companies', { organization_id: A.org, name: 'Y', name_normalized: 'y' }),
      );
      const deal = await ins(insert('deals', { organization_id: A.org, company_id: dealCompany }));
      const row = await ins(
        insert('import_rows', {
          organization_id: A.org,
          import_job_id: A.job,
          row_number: nextInt(),
          raw: '{"nome":"Bia"}',
          normalized: '{"nome":"bia"}',
          status: 'committed',
          errors: '[]',
          contact_id: contact,
          company_id: company,
          deal_id: deal,
        }),
      );
      return { row, contact, company, deal };
    });
  }
  const readRow = async (id: string) =>
    (
      await rows<Record<string, unknown>>(
        asWorker(A, (tx) =>
          tx.execute(sql`select import_job_id, row_number, raw, normalized, status, errors,
                                contact_id, company_id, deal_id
                         from app.import_rows where id = ${id}`),
        ),
      )
    )[0]!;

  it.each([
    ['contact_id', 'contacts', 'contact'],
    ['company_id', 'companies', 'company'],
    ['deal_id', 'deals', 'deal'],
  ] as const)(
    '%s: só a coluna é anulada; o restante da linha permanece',
    async (col, table, key) => {
      const s = await stagedRow();
      const before = await readRow(s.row);
      await ownerDelete(A.org, table, s[key]);
      const after = await readRow(s.row);
      expect(after[col]).toBeNull();
      expect(after).toEqual({ ...before, [col]: null });
      const org = await rows<{ organization_id: string }>(
        asWorker(A, (tx) =>
          tx.execute(sql`select organization_id from app.import_rows where id = ${s.row}`),
        ),
      );
      expect(org[0]!.organization_id).toBe(A.org);
    },
  );
});

describe('expurgo do staging preserva a origem permanente sem dados da linha', () => {
  it('evento e observação mantêm import_job_id e source_row_number', async () => {
    const s = await seedCanonical(app, worker, A.org, A.user);
    await ownerDelete(A.org, 'import_rows', s.row);
    for (const [t, id] of [
      ['timeline_events', s.event],
      ['field_observations', s.observation],
    ] as const) {
      const r = await rows<Record<string, unknown>>(
        asWorker(A, (tx) =>
          tx.execute(sql`select import_row_id, import_job_id, source_row_number, organization_id
                         from ${sql.raw('app.' + t)} where id = ${id}`),
        ),
      );
      expect(r[0], t).toEqual({
        import_row_id: null,
        import_job_id: s.job,
        source_row_number: s.rowNumber,
        organization_id: A.org,
      });
    }
  });

  it('exclusão do contato remove filhos em cascata, inclusive os somente inserção', async () => {
    const ids = await asWorker(A, async (tx) => {
      const ins = async (q: SQL) =>
        ((await tx.execute(q)) as { rows: { id: string }[] }).rows[0]!.id;
      const contact = await ins(insert('contacts', { organization_id: A.org, universe: 'lead' }));
      const o = { contact_id: contact };
      return {
        contact,
        contact_channels: await ins(stmt('contact_channels', A, o)),
        timeline_events: await ins(stmt('timeline_events', A, o)),
        field_observations: await ins(stmt('field_observations', A, o)),
        external_refs: await ins(stmt('external_refs', A, o)),
      };
    });
    await ownerDelete(A.org, 'contacts', ids.contact);
    for (const t of [
      'contact_channels',
      'timeline_events',
      'field_observations',
      'external_refs',
    ] as const) {
      const r = await rows<{ n: number }>(
        asWorker(A, (tx) =>
          tx.execute(
            sql`select count(*)::int as n from ${sql.raw('app.' + t)} where id = ${ids[t]}`,
          ),
        ),
      );
      expect(r[0]!.n, t).toBe(0);
    }
  });

  it('negócio ligado ao contato impede a exclusão do contato (NO ACTION, C4)', async () => {
    const s = await seedCanonical(app, worker, A.org, A.user);
    await expect(ownerDelete(A.org, 'contacts', s.contact)).rejects.toThrow(/deals_contact_fk/);
  });
});

describe('FKs manuais da migração 0007 no catálogo (após migrate/db:reset)', () => {
  it.each([
    ['timeline_events_row_fk', 'import_row_id', 'import_rows'],
    ['field_observations_row_fk', 'import_row_id', 'import_rows'],
    ['import_rows_contact_fk', 'contact_id', 'contacts'],
    ['import_rows_company_fk', 'company_id', 'companies'],
    ['import_rows_deal_fk', 'deal_id', 'deals'],
  ])('%s', async (name, col, ref) => {
    const { rows: r } = await migrator.query<{ def: string }>(
      `select pg_get_constraintdef(c.oid) as def from pg_constraint c
       join pg_namespace n on n.oid = c.connamespace
       where n.nspname = 'app' and c.conname = $1`,
      [name],
    );
    expect(r).toHaveLength(1);
    expect(r[0]!.def).toBe(
      `FOREIGN KEY (organization_id, ${col}) REFERENCES app.${ref}(organization_id, id) ON DELETE SET NULL (${col})`,
    );
  });
});
