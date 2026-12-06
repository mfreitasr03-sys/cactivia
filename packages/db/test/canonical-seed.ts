import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../src/client';
import { withTenant } from '../src/tenant';

/** Ids de um conjunto completo de linhas da Etapa 2 em uma organização. */
export interface CanonicalSeed {
  org: string;
  user: string;
  dataSource: string;
  profile: string;
  job: string;
  file: string;
  row: string;
  rowNumber: number;
  company: string;
  contact: string;
  channel: string;
  email: string;
  deal: string;
  externalRef: string;
  event: string;
  observation: string;
}

let counter = 0;
/** Inteiro positivo único no processo (números de linha, partes). */
export const nextInt = () => ++counter + Math.floor(Math.random() * 1_000_000) * 1000;
export const uniqueEmail = () => `p-${randomUUID()}@exemplo.test`;

type Value = string | number | boolean | null | Buffer;

/** INSERT parametrizado `app.<table>` a partir de um objeto coluna → valor. */
export function insert(table: string, cols: Record<string, Value>): SQL {
  const keys = Object.keys(cols);
  return sql`insert into ${sql.raw(`app.${table}`)} (${sql.raw(keys.join(', '))})
             values (${sql.join(
               keys.map((k) => sql`${cols[k]}`),
               sql`, `,
             )}) returning id`;
}

async function id(tx: { execute: (q: SQL) => Promise<unknown> }, q: SQL): Promise<string> {
  const r = (await tx.execute(q)) as { rows: { id: string }[] };
  return r.rows[0]!.id;
}

/**
 * Popula as 12 tabelas na organização, cada uma pelo papel que pode gravá-la:
 * a web cria fonte, perfil, job e parte do arquivo; o worker grava o restante.
 */
export async function seedCanonical(
  app: Database,
  worker: Database,
  org: string,
  user: string,
): Promise<CanonicalSeed> {
  const web = await withTenant(
    app,
    org,
    async (tx) => {
      const dataSource = await id(
        tx,
        insert('data_sources', {
          organization_id: org,
          type: 'csv',
          name: `CSV ${randomUUID()}`,
          created_by: user,
        }),
      );
      const profile = await id(
        tx,
        insert('mapping_profiles', {
          organization_id: org,
          data_source_id: dataSource,
          kind: 'contacts',
          name: 'Padrão',
        }),
      );
      const job = await id(
        tx,
        insert('import_jobs', {
          organization_id: org,
          data_source_id: dataSource,
          mapping_profile_id: profile,
          kind: 'contacts',
          created_by: user,
        }),
      );
      const content = Buffer.from('nome;email\nAna;ana@exemplo.test\n');
      const file = await id(
        tx,
        insert('import_files', {
          organization_id: org,
          import_job_id: job,
          part_number: 1,
          content,
          byte_size: content.length,
        }),
      );
      return { dataSource, profile, job, file };
    },
    { userId: user },
  );

  return withTenant(worker, org, async (tx) => {
    const rowNumber = nextInt();
    const row = await id(
      tx,
      insert('import_rows', {
        organization_id: org,
        import_job_id: web.job,
        row_number: rowNumber,
        raw: '{"nome":"Ana"}',
      }),
    );
    const company = await id(
      tx,
      insert('companies', {
        organization_id: org,
        name: 'Comercial Silva',
        name_normalized: 'comercial silva',
      }),
    );
    const contact = await id(
      tx,
      insert('contacts', { organization_id: org, universe: 'lead', company_id: company }),
    );
    const email = uniqueEmail();
    const channel = await id(
      tx,
      insert('contact_channels', {
        organization_id: org,
        contact_id: contact,
        channel: 'email',
        value_normalized: email,
      }),
    );
    const deal = await id(
      tx,
      insert('deals', { organization_id: org, contact_id: contact, status: 'lost' }),
    );
    const externalRef = await id(
      tx,
      insert('external_refs', {
        organization_id: org,
        data_source_id: web.dataSource,
        entity_type: 'contact',
        external_id: randomUUID(),
        contact_id: contact,
      }),
    );
    const event = await id(
      tx,
      insert('timeline_events', {
        organization_id: org,
        contact_id: contact,
        deal_id: deal,
        type: 'proposal',
        occurred_at: '2026-03-10T12:00:00Z',
        source: 'csv',
        import_job_id: web.job,
        source_row_number: rowNumber,
        import_row_id: row,
        dedup_key: randomUUID(),
      }),
    );
    const observation = await id(
      tx,
      insert('field_observations', {
        organization_id: org,
        contact_id: contact,
        field: 'full_name',
        value: '"Ana"',
        source: 'csv',
        import_job_id: web.job,
        source_row_number: rowNumber,
        import_row_id: row,
      }),
    );
    return {
      org,
      user,
      ...web,
      row,
      rowNumber,
      company,
      contact,
      channel,
      email,
      deal,
      externalRef,
      event,
      observation,
    };
  });
}
