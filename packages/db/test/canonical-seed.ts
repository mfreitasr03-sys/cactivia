import { randomBytes, randomUUID } from 'node:crypto';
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

// --- Etapa 2, PR 2.3: esquema de política -------------------------------------------

export interface PolicySeed {
  shaJob: string;
  sha: string;
  attestation: string;
  permission: string;
  suppression: string;
  hmac: Buffer;
}

export const randomSha = () => randomBytes(32).toString('hex');

/**
 * Um atestado (web, pelo owner da semente), uma permissão e uma supressão (worker).
 * O job do atestado já nasce com o hash (a web só altera `status` do job).
 */
export async function seedPolicy(
  app: Database,
  worker: Database,
  s: CanonicalSeed,
): Promise<PolicySeed> {
  const sha = randomSha();
  const web = await withTenant(
    app,
    s.org,
    async (tx) => {
      const shaJob = await id(
        tx,
        insert('import_jobs', {
          organization_id: s.org,
          data_source_id: s.dataSource,
          kind: 'contacts',
          file_sha256: sha,
          status: 'queued',
          created_by: s.user,
        }),
      );
      const attestation = await id(tx, attestationInsert(s, shaJob, sha));
      await id(tx, declarationInsert(s, shaJob, sha));
      return { shaJob, attestation };
    },
    { userId: s.user },
  );
  const hmac = randomBytes(32);
  return withTenant(worker, s.org, async (tx) => {
    const permission = await id(
      tx,
      insert('communication_permissions', {
        organization_id: s.org,
        contact_channel_id: s.channel,
        channel: 'email',
        purpose: 'commercial_reactivation',
        legal_basis: 'legitimate_interest',
        status: 'granted',
        source: 'csv_import',
        evidence: '{"column":"opt_in_em"}',
        attestation_id: web.attestation,
        captured_at: '2026-01-01T00:00:00Z',
      }),
    );
    const suppression = await id(
      tx,
      insert('suppression_entries', {
        organization_id: s.org,
        channel: 'email',
        purpose: 'commercial_reactivation',
        value_kind: 'email',
        value_hmac: hmac,
        key_version: 'v1',
        reason: 'opt_out',
        source: 'teste',
      }),
    );
    return { ...web, sha, permission, suppression, hmac };
  });
}

/** INSERT de declaração válida (sobrescrevível), pelo owner da semente, via web. */
export function declarationInsert(
  s: CanonicalSeed,
  job: string,
  sha: string,
  o: Record<string, Value | SQL> = {},
): SQL {
  const cols: Record<string, Value | SQL> = {
    organization_id: s.org,
    import_job_id: job,
    file_sha256: sha,
    mapping_profile_id: s.profile,
    column_map: '{"fields":{},"columns":{},"alertJustifications":{},"options":{}}',
    declared_by: s.user,
    declarant_role: 'owner',
    declaration_text_version: 'v1',
    declaration_text_sha256: 'b'.repeat(64),
    ...o,
  };
  const keys = Object.keys(cols);
  return sql`insert into app.import_declarations (${sql.raw(keys.join(', '))})
             values (${sql.join(
               keys.map((k) => {
                 const v = cols[k];
                 return v && typeof v === 'object' && !Buffer.isBuffer(v) ? (v as SQL) : sql`${v}`;
               }),
               sql`, `,
             )}) returning id`;
}

/** INSERT de atestado válido (sobrescrevível); horário de reautenticação = agora. */
export function attestationInsert(
  s: CanonicalSeed,
  job: string,
  sha: string,
  o: Record<string, Value | SQL> = {},
): SQL {
  const cols: Record<string, Value | SQL> = {
    organization_id: s.org,
    import_job_id: job,
    file_sha256: sha,
    row_scope: '{"type":"all"}',
    channels: '{email,whatsapp}',
    purpose: 'commercial_reactivation',
    legal_basis: 'legitimate_interest',
    source_description: 'Base de clientes do CRM',
    evidence_refs: '["politica-captacao-v3"]',
    declaration_text_version: 'v1',
    declaration_text_sha256: 'a'.repeat(64),
    attested_by: s.user,
    attester_role: 'owner',
    reauthenticated_at: sql`now()`,
    ...o,
  };
  const keys = Object.keys(cols);
  return sql`insert into app.permission_attestations (${sql.raw(keys.join(', '))})
             values (${sql.join(
               keys.map((k) => {
                 const v = cols[k];
                 return v && typeof v === 'object' && !Buffer.isBuffer(v) ? (v as SQL) : sql`${v}`;
               }),
               sql`, `,
             )}) returning id`;
}
