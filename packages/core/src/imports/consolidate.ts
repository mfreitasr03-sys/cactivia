// Uso aprovado de withTenant: contexto de SISTEMA do worker — não há usuário nem
// membership; a organização vem do payload como localizador e o job é
// recarregado sob RLS forçada (ver WITH_TENANT_ALLOWED em eslint.config.mjs e
// docs/development/etapa-2.md §12.10).
import { sql } from 'drizzle-orm';
import { QUEUES, type SuppressionKeyring } from '@retorna/config';
import { runIdempotent, withTenant, type Database, type Tx } from '@retorna/db';
import { recordAudit } from '../audit';
import {
  IngestionError,
  eventDedupKey,
  readCsvImport,
  type ActivityCandidate,
  type CanonicalCandidate,
  type ContactCandidate,
  type IdentityKeys,
  type Issue,
} from '../ingestion';
import {
  applyImportPermissions,
  attestationCoversRow,
  isErasureSuppressed,
  requireKeyring,
  SuppressionError,
  type ApplyImportPermissionsResult,
  type CoveringAttestation,
} from '../policy';
import { ImportError } from './errors';

/**
 * Etapa 2, PR 2.5c — consolidação pelo worker (etapa-2.md §12.4–§12.12).
 *
 * Desenho transacional:
 * - Staging (`import_rows`) em transação própria, retomável pela unicidade
 *   (job, row_number): encenar não é efeito de negócio e linhas só ganham
 *   estado final dentro da transação de consolidação (§12.5, passo 6).
 * - Consolidação em UMA transação via `runIdempotent(escopo = nome da fila,
 *   chave = importJobId)`: transição condicional `queued → processing`, chave
 *   de idempotência, efeitos canônicos, estados finais das linhas, `stats`,
 *   transição para `completed` e auditoria — tudo ou nada. Falha antes do
 *   commit não deixa efeito parcial nem job preso em `processing`; a
 *   reentrega do pg-boss refaz o trabalho sobre o estado persistido.
 * - Erro estrutural de leitura é definitivo: o job vai a `failed`
 *   (`failure_stage = 'reading'`) numa transação curta separada, com as
 *   linhas encenadas preservadas como evidência (§12.4).
 * - Erro inesperado na consolidação propaga (rollback + retry da fila); na
 *   última tentativa, o job vai a `failed` (`failure_stage = 'consolidation'`)
 *   com os contadores do estado persistido — nunca `completed` com pendências
 *   (§12.11).
 *
 * Permissões de comunicação (§12.5 passo 5, §12.8): desde o PR 2.5d, a
 * consolidação deriva `communication_permissions` da evidência por linha ou
 * do atestado que cobre a linha, pelo serviço `policy` (obrigações I5/I8),
 * dentro da mesma transação. Sem evidência válida, o contato entra SEM
 * permissão — pode ser analisado, não contatado.
 */

export const IMPORT_QUEUE_SCOPE = QUEUES.import.name;

export interface ImportJobPayload {
  importJobId: string;
  organizationId: string;
}

export interface ImportJobStats {
  totalRows: number;
  committed: number;
  invalid: number;
  conflict: number;
  duplicateInFile: number;
  skipped: number;
  /** Linhas bloqueadas pelo gate anti-ressurreição (Etapa 2.7c-2). */
  erasureSuppressed: number;
  pending: number;
  fileSha256: string | null;
  byteSize: number | null;
  limitations: string[];
  /** Relatório da lista branca: colunas ignoradas/descartadas (só nomes). */
  ignoredColumns: string[];
  discardedColumns: { column: string; field: string | null; reason: string }[];
  /** Permissões derivadas na consolidação (§12.8, PR 2.5d). */
  permissions: { granted: number; alreadyReflected: number; blockedByRevocation: number };
}

export type ProcessImportOutcome =
  | { status: 'completed'; stats: ImportJobStats }
  | { status: 'duplicate' }
  | { status: 'already_terminal'; jobStatus: string }
  | { status: 'job_not_found' }
  | { status: 'failed'; stage: 'reading' | 'consolidation'; reason: string };

interface JobRow {
  id: string;
  status: string;
  kind: 'contacts' | 'activities';
  data_source_id: string;
  mapping_profile_id: string | null;
  file_sha256: string | null;
  byte_size: number | null;
  row_count: number | null;
  reference_date: string | null;
}

function rowsOf<T>(res: unknown): T[] {
  return (res as { rows: T[] }).rows;
}

async function loadJob(tx: Tx, jobId: string): Promise<JobRow | null> {
  const rows = rowsOf<JobRow>(
    await tx.execute(sql`
      select id, status, kind, data_source_id, mapping_profile_id, file_sha256,
             byte_size, row_count, reference_date
      from app.import_jobs where id = ${jobId}`),
  );
  return rows[0] ?? null;
}

/** Contadores por estado final de linha (§12.12), lidos do staging persistido. */
async function countRowsByStatus(tx: Tx, jobId: string): Promise<Record<string, number>> {
  const rows = rowsOf<{ status: string; n: number }>(
    await tx.execute(sql`
      select status, count(*)::int as n from app.import_rows
      where import_job_id = ${jobId} group by status`),
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

const NO_PERMISSIONS = { granted: 0, alreadyReflected: 0, blockedByRevocation: 0 };

function statsFromCounts(
  job: JobRow,
  counts: Record<string, number>,
  limitations: string[],
  permissions: ImportJobStats['permissions'] = NO_PERMISSIONS,
  columns: Pick<ImportJobStats, 'ignoredColumns' | 'discardedColumns'> = {
    ignoredColumns: [],
    discardedColumns: [],
  },
): ImportJobStats {
  const total = job.row_count ?? Object.values(counts).reduce((a, b) => a + b, 0);
  return {
    totalRows: total,
    committed: counts['committed'] ?? 0,
    invalid: counts['invalid'] ?? 0,
    conflict: counts['conflict'] ?? 0,
    duplicateInFile: counts['duplicate_in_file'] ?? 0,
    skipped: counts['skipped'] ?? 0,
    erasureSuppressed: counts['erasure_suppressed'] ?? 0,
    pending: counts['pending'] ?? 0,
    fileSha256: job.file_sha256,
    byteSize: job.byte_size,
    limitations,
    ignoredColumns: columns.ignoredColumns,
    discardedColumns: columns.discardedColumns,
    permissions,
  };
}

/** Marca o job como `failed` numa transação curta (fora da transação abortada). */
async function markImportFailed(
  db: Database,
  organizationId: string,
  jobId: string,
  stage: 'reading' | 'consolidation',
  reason: string,
): Promise<void> {
  await withTenant(db, organizationId, async (tx) => {
    const job = await loadJob(tx, jobId);
    if (!job || (job.status !== 'queued' && job.status !== 'processing')) return;
    const counts = await countRowsByStatus(tx, jobId);
    const stats = {
      ...statsFromCounts(job, counts, []),
      failure_stage: stage,
      reason,
    };
    const updated = rowsOf<{ id: string }>(
      await tx.execute(sql`
        update app.import_jobs
        set status = 'failed', stats = ${JSON.stringify(stats)}::jsonb,
            completed_at = now(), updated_at = now()
        where id = ${jobId} and status in ('queued', 'processing')
        returning id`),
    );
    if (updated.length === 0) return;
    await recordAudit(tx, {
      organizationId,
      actor: { type: 'system' },
      action: 'import.failed',
      entityType: 'import_job',
      entityId: jobId,
      metadata: { failure_stage: stage, reason },
    });
  });
}

/* ------------------------------------------------------------------ */
/* Staging (§12.4)                                                     */
/* ------------------------------------------------------------------ */

type StageOutcome =
  | {
      kind: 'staged';
      limitations: string[];
      ignoredColumns: string[];
      discardedColumns: ImportJobStats['discardedColumns'];
    }
  | { kind: 'structural_error'; code: string; limitations: string[] }
  | { kind: 'not_found' }
  | { kind: 'not_queued'; jobStatus: string }
  | { kind: 'duplicate' };

export const STAGE_BATCH_SIZE = 500;

/**
 * Travas consultivas adquiridas em lotes de até 500 chaves por query: uma
 * query com todas as chaves estouraria o limite de parâmetros do Postgres
 * (65.535) numa importação grande (2 chaves/linha × 100 mil linhas). Os
 * lotes são fatias consecutivas da lista já ordenada globalmente e são
 * executados em sequência, então a ordem de aquisição continua sendo a
 * ordem fixa global que evita deadlock entre importações concorrentes.
 */
export const LOCK_BATCH_SIZE = 500;

export function lockKeyBatches(sortedKeys: readonly string[]): string[][] {
  const batches: string[][] = [];
  for (let i = 0; i < sortedKeys.length; i += LOCK_BATCH_SIZE) {
    batches.push(sortedKeys.slice(i, i + LOCK_BATCH_SIZE));
  }
  return batches;
}

const STAGED_STATUS: Record<CanonicalCandidate['status'], string> = {
  valid: 'pending',
  invalid: 'invalid',
  skipped: 'skipped',
  duplicate_in_file: 'duplicate_in_file',
  conflict: 'conflict',
};

async function stageImport(
  db: Database,
  organizationId: string,
  jobId: string,
): Promise<StageOutcome> {
  return withTenant(db, organizationId, async (tx) => {
    const job = await loadJob(tx, jobId);
    if (!job) return { kind: 'not_found' } as const;
    if (job.status !== 'queued') return { kind: 'not_queued', jobStatus: job.status } as const;

    const counts = await countRowsByStatus(tx, jobId);
    const stagedTotal = Object.values(counts).reduce((a, b) => a + b, 0);
    if (job.row_count !== null && stagedTotal === job.row_count && stagedTotal > 0)
      return { kind: 'staged', limitations: [], ignoredColumns: [], discardedColumns: [] } as const;

    // [2.7c-3b] Chave persistida barra a reexecução mesmo sem as partes: o
    // expurgo (S1 após exclusão, ou retenção 2.5d) apaga as partes de um
    // job concluído, e a releitura do CSV falharia (empty_file) antes de
    // runIdempotent ver a chave. A checagem aqui é só leitura; a reserva
    // continua em runIdempotent (a chave só é visível após o COMMIT da
    // consolidação anterior, então não há corrida com uma execução em curso).
    const keyed = rowsOf<{ n: number }>(
      await tx.execute(sql`
        select count(*)::int as n from ops.idempotency_keys
        where scope = ${IMPORT_QUEUE_SCOPE} and key = ${jobId}`),
    );
    if (keyed[0]!.n > 0) return { kind: 'duplicate' } as const;

    // Mapeamento efetivo: o da declaração registrada; sem declaração, o do
    // perfil vinculado ao job. Sem nenhum dos dois, não há como interpretar o
    // arquivo — erro definitivo de leitura.
    const declRows = rowsOf<{ column_map: unknown }>(
      await tx.execute(sql`
        select column_map from app.import_declarations
        where import_job_id = ${jobId} order by declared_at desc limit 1`),
    );
    let columnMap: unknown = declRows[0]?.column_map ?? null;
    if (columnMap === null && job.mapping_profile_id) {
      const prof = rowsOf<{ column_map: unknown }>(
        await tx.execute(sql`
          select column_map from app.mapping_profiles where id = ${job.mapping_profile_id}`),
      );
      columnMap = prof[0]?.column_map ?? null;
    }
    if (columnMap === null)
      return { kind: 'structural_error', code: 'mapping_not_found', limitations: [] } as const;

    const orgRows = rowsOf<{ timezone: string }>(
      await tx.execute(sql`
        select timezone from app.organizations where id = ${organizationId}`),
    );
    const timeZone = orgRows[0]?.timezone ?? 'UTC';

    const partRows = rowsOf<{ part_number: number }>(
      await tx.execute(sql`
        select part_number from app.import_files
        where import_job_id = ${jobId} order by part_number`),
    );
    // ByteSource re-iterável (§11 A14): lê parte a parte, sem montar o
    // arquivo inteiro em memória; todas as leituras usam a transação do
    // staging.
    const source = async function* () {
      for (const p of partRows) {
        const rows = rowsOf<{ content: unknown }>(
          await tx.execute(sql`
            select content from app.import_files
            where import_job_id = ${jobId} and part_number = ${p.part_number}`),
        );
        const content = rows[0]?.content as { data?: number[] } | Uint8Array | undefined;
        if (content instanceof Uint8Array) yield content;
        else if (content) yield new Uint8Array(content.data ?? []);
      }
    };

    const imp = await readCsvImport(source, {
      columnMap,
      kind: job.kind,
      timeZone,
      dataSourceId: job.data_source_id,
      importJobId: jobId,
    });
    let structural: string | null = null;
    // Staging em lotes multi-row (auditoria de altos): uma query por linha
    // tornava o teto de 100 mil linhas inalcançável só no encenamento.
    // 500 linhas/lote = 200 queries no teto, parâmetros bem abaixo do limite
    // do Postgres (500 x 7). A semântica não muda: mesma transação, mesmo
    // on-conflict, e no erro estrutural o lote pendente é gravado antes de
    // retornar, preservando as linhas já lidas como evidência (§12.4).
    const pending: CanonicalCandidate[] = [];
    const flushStaged = async () => {
      if (pending.length === 0) return;
      const values = pending.map((candidate) => {
        const ref = candidate.origin.ref;
        const rowNumber = ref.type === 'file' ? ref.rowNumber : 0;
        return sql`(${organizationId}, ${jobId}, ${rowNumber},
                  ${JSON.stringify(candidate.raw)}::jsonb,
                  ${JSON.stringify(candidate)}::jsonb,
                  ${STAGED_STATUS[candidate.status]},
                  ${JSON.stringify(candidate.issues)}::jsonb)`;
      });
      pending.length = 0;
      await tx.execute(sql`
        insert into app.import_rows
          (organization_id, import_job_id, row_number, raw, normalized, status, errors)
        values ${sql.join(values, sql`, `)}
        on conflict (organization_id, import_job_id, row_number) do nothing`);
    };
    try {
      for await (const candidate of imp.candidates) {
        pending.push(candidate);
        if (pending.length >= STAGE_BATCH_SIZE) await flushStaged();
      }
      await flushStaged();
    } catch (e) {
      if (e instanceof IngestionError) await flushStaged();
      // Erro estrutural é erro de domínio (JS), não de banco: a transação
      // segue válida e as linhas já encenadas são preservadas como evidência
      // (§12.4). Qualquer outra exceção aborta o staging inteiro.
      if (e instanceof IngestionError) structural = e.code;
      else throw e;
    }
    const coverage = imp.coverage();
    const limitations = coverage.limitations as unknown as string[];
    if (structural) return { kind: 'structural_error', code: structural, limitations } as const;
    return {
      kind: 'staged',
      limitations,
      ignoredColumns: coverage.ignoredColumns,
      discardedColumns: coverage.discardedColumns,
    } as const;
  });
}

/* ------------------------------------------------------------------ */
/* Identidade (D4, §12.6) e observações (D5, §12.7)                    */
/* ------------------------------------------------------------------ */

type Resolution =
  { kind: 'found'; id: string } | { kind: 'none' } | { kind: 'conflict'; ids: string[] };

/** Chaves exatas, na ordem do D4: id externo → e-mail → telefone (whatsapp/telefone). */
async function resolveContact(
  tx: Tx,
  dataSourceId: string,
  keys: IdentityKeys,
): Promise<Resolution> {
  const ids = new Set<string>();
  if (keys.externalId) {
    const rows = rowsOf<{ contact_id: string | null }>(
      await tx.execute(sql`
        select contact_id from app.external_refs
        where data_source_id = ${dataSourceId} and entity_type = 'contact'
          and external_id = ${keys.externalId}`),
    );
    for (const r of rows) if (r.contact_id) ids.add(r.contact_id);
  }
  // Chaves em lote (auditoria de altos): uma query por tipo de chave, não
  // uma por chave — o conjunto de ids e a regra de conflito são os mesmos.
  if (keys.emails.length > 0) {
    const rows = rowsOf<{ contact_id: string }>(
      await tx.execute(sql`
        select contact_id from app.contact_channels
        where channel = 'email'
          and value_normalized in (${sql.join(
            keys.emails.map((e) => sql`${e}`),
            sql`, `,
          )})`),
    );
    for (const r of rows) ids.add(r.contact_id);
  }
  if (keys.phones.length > 0) {
    const rows = rowsOf<{ contact_id: string }>(
      await tx.execute(sql`
        select contact_id from app.contact_channels
        where channel in ('whatsapp', 'phone')
          and value_normalized in (${sql.join(
            keys.phones.map((ph) => sql`${ph}`),
            sql`, `,
          )})`),
    );
    for (const r of rows) ids.add(r.contact_id);
  }
  if (ids.size === 0) return { kind: 'none' };
  if (ids.size === 1) return { kind: 'found', id: [...ids][0]! };
  return { kind: 'conflict', ids: [...ids] };
}

async function resolveCompany(
  tx: Tx,
  dataSourceId: string,
  company: NonNullable<ContactCandidate['contact']['company']>,
): Promise<Resolution> {
  const ids = new Set<string>();
  if (company.externalId) {
    const rows = rowsOf<{ company_id: string | null }>(
      await tx.execute(sql`
        select company_id from app.external_refs
        where data_source_id = ${dataSourceId} and entity_type = 'company'
          and external_id = ${company.externalId}`),
    );
    for (const r of rows) if (r.company_id) ids.add(r.company_id);
  }
  if (company.document) {
    const rows = rowsOf<{ id: string }>(
      await tx.execute(sql`
        select id from app.companies where document = ${company.document}`),
    );
    for (const r of rows) ids.add(r.id);
  }
  const byName = rowsOf<{ id: string }>(
    await tx.execute(sql`
      select id from app.companies where name_normalized = ${company.nameNormalized}`),
  );
  for (const r of byName) ids.add(r.id);
  if (ids.size === 0) return { kind: 'none' };
  if (ids.size === 1) return { kind: 'found', id: [...ids][0]! };
  return { kind: 'conflict', ids: [...ids] };
}

interface FieldSpec {
  field: string;
  column: string;
  value: unknown;
}

interface Origin {
  jobId: string;
  rowNumber: number;
  rowId: string;
}

/**
 * D5 (§12.7): todo valor informado vira observação; o valor canônico só muda
 * quando a nova observação tem data igual/posterior à do valor vigente, e
 * observação sem data nunca substitui valor com data. Observação repetida
 * (mesma entidade, campo, valor e data) é ignorada.
 */
async function applyFields(
  tx: Tx,
  organizationId: string,
  table: 'contacts' | 'companies' | 'deals',
  refColumn: 'contact_id' | 'company_id' | 'deal_id',
  entityId: string,
  fields: FieldSpec[],
  origin: Origin,
  observedAt: string | null,
  assumptions: unknown,
): Promise<void> {
  // Batching da consolidação: antes eram até 4 queries por campo
  // (repetida, agregado, insert da observação, update canônico). Agora são
  // no máximo 3 queries por chamada, qualquer que seja o nº de campos:
  // 1 leitura agregada de todos os campos, 1 insert multi-row das
  // observações e 1 update com todas as colunas aplicadas. A regra D5 por
  // campo (repetida ignora; data igual/posterior aplica; sem data só aplica
  // sem valor vigente) é idêntica — só muda o transporte. Os nomes de campo
  // de cada chamada são únicos por construção; se um dia repetirem, vale a
  // última ocorrência, como valeria na aplicação sequencial.
  const byField = new Map<string, FieldSpec>();
  for (const f of fields) {
    if (f.value === null || f.value === undefined) continue;
    byField.set(f.field, f);
  }
  const present = [...byField.values()];
  if (present.length === 0) return;

  const wanted = sql.join(
    present.map((f) => sql`(${f.field}, ${JSON.stringify(f.value)}::jsonb)`),
    sql`, `,
  );
  const state = rowsOf<{
    field: string;
    applied_count: number;
    max_obs: string | null;
    repeated: boolean;
  }>(
    await tx.execute(sql`
      with wanted(field, value) as (values ${wanted})
      select w.field,
             count(o.id) filter (where o.applied)::int as applied_count,
             max(o.observed_at) filter (where o.applied) as max_obs,
             coalesce(bool_or(
               o.value = w.value
               and o.observed_at is not distinct from ${observedAt}::timestamptz
             ), false) as repeated
      from wanted w
      left join app.field_observations o
        on o.${sql.raw(refColumn)} = ${entityId} and o.field = w.field
      group by w.field`),
  );
  const stateByField = new Map(state.map((r) => [r.field, r]));

  const observations: ReturnType<typeof sql>[] = [];
  const assignments: ReturnType<typeof sql>[] = [];
  for (const f of present) {
    const st = stateByField.get(f.field);
    if (st?.repeated) continue;
    const appliedCount = st?.applied_count ?? 0;
    const maxObs = st?.max_obs ?? null;
    const applies =
      observedAt !== null
        ? maxObs === null || new Date(observedAt) >= new Date(maxObs)
        : appliedCount === 0;
    const valueJson = JSON.stringify(f.value);
    observations.push(sql`(${organizationId}, ${entityId}, ${f.field}, ${valueJson}::jsonb,
              'csv_import', ${origin.jobId}, ${origin.rowNumber}, ${origin.rowId},
              ${observedAt}::timestamptz, ${JSON.stringify(assumptions ?? {})}::jsonb,
              ${applies})`);
    if (!applies) continue;
    if (f.column === 'product_names') {
      assignments.push(
        sql`product_names = (select array_agg(x) from jsonb_array_elements_text(${valueJson}::jsonb) as x)`,
      );
    } else {
      assignments.push(sql`${sql.raw(f.column)} = ${f.value as string}`);
    }
  }
  if (observations.length === 0) return;
  await tx.execute(sql`
    insert into app.field_observations
      (organization_id, ${sql.raw(refColumn)}, field, value, source,
       import_job_id, source_row_number, import_row_id, observed_at,
       assumptions, applied)
    values ${sql.join(observations, sql`, `)}`);
  if (assignments.length === 0) return;
  await tx.execute(sql`
    update app.${sql.raw(table)} set ${sql.join(assignments, sql`, `)}
    where id = ${entityId}`);
}

async function insertExternalRef(
  tx: Tx,
  organizationId: string,
  dataSourceId: string,
  entityType: 'contact' | 'company' | 'deal',
  externalId: string,
  refColumn: 'contact_id' | 'company_id' | 'deal_id',
  entityId: string,
): Promise<void> {
  await tx.execute(sql`
    insert into app.external_refs
      (organization_id, data_source_id, entity_type, external_id, ${sql.raw(refColumn)})
    values (${organizationId}, ${dataSourceId}, ${entityType}, ${externalId}, ${entityId})
    on conflict do nothing`);
}

/* ------------------------------------------------------------------ */
/* Consolidação por linha (§12.5)                                      */
/* ------------------------------------------------------------------ */

interface RowOutcome {
  status: 'committed' | 'conflict' | 'invalid' | 'erasure_suppressed';
  contactId?: string | null;
  companyId?: string | null;
  dealId?: string | null;
  extraIssues?: Issue[];
  permissions?: ApplyImportPermissionsResult;
}

function observedAtFor(job: JobRow, candidate: CanonicalCandidate): string | null {
  if (job.reference_date) return job.reference_date;
  return candidate.observedAt;
}

async function consolidateContactRow(
  tx: Tx,
  organizationId: string,
  job: JobRow,
  rowId: string,
  rowNumber: number,
  candidate: ContactCandidate,
  attestations: CoveringAttestation[],
  keyring: SuppressionKeyring | null,
): Promise<RowOutcome> {
  // Gate anti-ressurreição (Etapa 2.7c-2): PRIMEIRA instrução — antes de
  // resolveContact, de resolveCompany e de qualquer escrita.
  const suppressed = await isErasureSuppressed(tx, organizationId, keyring, {
    emails: candidate.identity.emails,
    phones: candidate.identity.phones,
    externalRefs: candidate.identity.externalId
      ? [{ dataSourceId: job.data_source_id, externalId: candidate.identity.externalId }]
      : [],
  });
  if (suppressed)
    return {
      status: 'erasure_suppressed',
      extraIssues: [{ level: 'row', code: 'erasure_suppressed' }],
    };

  const data = candidate.contact;
  const origin: Origin = { jobId: job.id, rowNumber, rowId };
  const observedAt = observedAtFor(job, candidate);

  const contactRes = await resolveContact(tx, job.data_source_id, candidate.identity);
  if (contactRes.kind === 'conflict')
    return {
      status: 'conflict',
      extraIssues: [
        {
          level: 'row',
          code: 'identity_conflict',
          detail: `contactos distintos para as chaves da linha: ${contactRes.ids.join(', ')}`,
        },
      ],
    };

  let companyId: string | null = null;
  if (data.company) {
    const companyRes = await resolveCompany(tx, job.data_source_id, data.company);
    if (companyRes.kind === 'conflict')
      return {
        status: 'conflict',
        extraIssues: [
          {
            level: 'row',
            code: 'identity_conflict',
            detail: `empresas distintas para as chaves da linha: ${companyRes.ids.join(', ')}`,
          },
        ],
      };
    if (companyRes.kind === 'found') {
      companyId = companyRes.id;
    } else {
      const created = rowsOf<{ id: string }>(
        await tx.execute(sql`
          insert into app.companies
            (organization_id, name, name_normalized, document, segment, raw)
          values (${organizationId}, ${data.company.name}, ${data.company.nameNormalized},
                  ${data.company.document}, ${data.company.segment}, '{}'::jsonb)
          returning id`),
      );
      companyId = created[0]!.id;
      if (data.company.externalId)
        await insertExternalRef(
          tx,
          organizationId,
          job.data_source_id,
          'company',
          data.company.externalId,
          'company_id',
          companyId,
        );
    }
    await applyFields(
      tx,
      organizationId,
      'companies',
      'company_id',
      companyId,
      [
        { field: 'name', column: 'name', value: data.company.name },
        { field: 'document', column: 'document', value: data.company.document },
        { field: 'segment', column: 'segment', value: data.company.segment },
      ],
      origin,
      observedAt,
      candidate.assumptions,
    );
  }

  let contactId: string;
  if (contactRes.kind === 'found') {
    contactId = contactRes.id;
  } else {
    const created = rowsOf<{ id: string }>(
      await tx.execute(sql`
        insert into app.contacts
          (organization_id, full_name, first_name, company_id, universe,
           lifecycle_stage, owner_name, last_interaction_at, has_sensitive_data, raw)
        values (${organizationId}, ${data.fullName}, ${data.firstName}, ${companyId},
                ${data.universe ?? 'lead'}, ${data.lifecycleStage}, ${data.ownerName},
                ${data.lastInteractionAt}::timestamptz, ${candidate.hasRestrictedData},
                ${JSON.stringify(candidate.raw)}::jsonb)
        returning id`),
    );
    contactId = created[0]!.id;
  }
  if (candidate.identity.externalId)
    await insertExternalRef(
      tx,
      organizationId,
      job.data_source_id,
      'contact',
      candidate.identity.externalId,
      'contact_id',
      contactId,
    );
  if (data.channels.length > 0) {
    const channelValues = sql.join(
      data.channels.map((ch) => sql`(${organizationId}, ${contactId}, ${ch.channel}, ${ch.value})`),
      sql`, `,
    );
    await tx.execute(sql`
      insert into app.contact_channels
        (organization_id, contact_id, channel, value_normalized)
      values ${channelValues}
      on conflict do nothing`);
  }
  await applyFields(
    tx,
    organizationId,
    'contacts',
    'contact_id',
    contactId,
    [
      ...(companyId ? [{ field: 'company_id', column: 'company_id', value: companyId }] : []),
      { field: 'full_name', column: 'full_name', value: data.fullName },
      { field: 'first_name', column: 'first_name', value: data.firstName },
      { field: 'universe', column: 'universe', value: data.universe },
      { field: 'lifecycle_stage', column: 'lifecycle_stage', value: data.lifecycleStage },
      { field: 'owner_name', column: 'owner_name', value: data.ownerName },
      {
        field: 'last_interaction_at',
        column: 'last_interaction_at',
        value: data.lastInteractionAt,
      },
    ],
    origin,
    observedAt,
    candidate.assumptions,
  );
  if (candidate.hasRestrictedData) {
    // D13: os valores restritos ficam separados (staging); o contato só
    // recebe a marca. Nenhum valor restrito alimenta observação ou inferência.
    await tx.execute(sql`
      update app.contacts set has_sensitive_data = true
      where id = ${contactId} and has_sensitive_data = false`);
  }

  let dealId: string | null = null;
  if (data.deal) {
    const deal = data.deal;
    let existing: string | null = null;
    if (deal.externalId) {
      const rows = rowsOf<{ deal_id: string | null }>(
        await tx.execute(sql`
          select deal_id from app.external_refs
          where data_source_id = ${job.data_source_id} and entity_type = 'deal'
            and external_id = ${deal.externalId}`),
      );
      existing = rows[0]?.deal_id ?? null;
    } else if (deal.title && deal.openedAt) {
      const rows = rowsOf<{ id: string }>(
        await tx.execute(sql`
          select id from app.deals
          where contact_id = ${contactId} and title = ${deal.title}
            and opened_at = ${deal.openedAt}::timestamptz
          order by created_at limit 1`),
      );
      existing = rows[0]?.id ?? null;
    }
    if (existing) {
      dealId = existing;
    } else {
      const created = rowsOf<{ id: string }>(
        await tx.execute(sql`
          insert into app.deals
            (organization_id, contact_id, company_id, title, stage, status,
             amount, currency, product_names, loss_reason_raw, opened_at, closed_at, raw)
          values (${organizationId}, ${contactId}, ${companyId}, ${deal.title},
                  ${deal.stage}, ${deal.status}, ${deal.amount}::numeric,
                  ${deal.currency},
                  (select coalesce(array_agg(x), '{}'::text[])
                   from jsonb_array_elements_text(${JSON.stringify(deal.productNames)}::jsonb) as x),
                  ${deal.lossReasonRaw},
                  ${deal.openedAt}::timestamptz, ${deal.closedAt}::timestamptz, '{}'::jsonb)
          returning id`),
      );
      dealId = created[0]!.id;
      if (deal.externalId)
        await insertExternalRef(
          tx,
          organizationId,
          job.data_source_id,
          'deal',
          deal.externalId,
          'deal_id',
          dealId,
        );
    }
    await applyFields(
      tx,
      organizationId,
      'deals',
      'deal_id',
      dealId,
      [
        { field: 'title', column: 'title', value: deal.title },
        { field: 'stage', column: 'stage', value: deal.stage },
        { field: 'status', column: 'status', value: deal.status },
        { field: 'amount', column: 'amount', value: deal.amount },
        { field: 'currency', column: 'currency', value: deal.currency },
        {
          field: 'product_names',
          column: 'product_names',
          value: deal.productNames.length ? deal.productNames : null,
        },
        { field: 'loss_reason_raw', column: 'loss_reason_raw', value: deal.lossReasonRaw },
        { field: 'opened_at', column: 'opened_at', value: deal.openedAt },
        { field: 'closed_at', column: 'closed_at', value: deal.closedAt },
      ],
      origin,
      observedAt,
      candidate.assumptions,
    );
  }

  // Permissões (§12.8, PR 2.5d): evidência por linha ou atestado que cobre a
  // linha geram `communication_permissions` nos canais que ESTA linha
  // forneceu para o contato, dentro da mesma transação. Sem evidência
  // válida, nenhum registro é criado — o contato é importado sem permissão.
  const attestation = attestations.find((a) => attestationCoversRow(a.rowScope, rowNumber)) ?? null;
  let permissions: ApplyImportPermissionsResult | undefined;
  if (data.channels.length > 0 && (data.permissionEvidence || attestation)) {
    const pairs = sql.join(
      data.channels.map((c) => sql`(${c.channel}, ${c.value})`),
      sql`, `,
    );
    const channelRows = rowsOf<{ id: string; channel: string }>(
      await tx.execute(sql`
        select id, channel from app.contact_channels
        where organization_id = ${organizationId} and contact_id = ${contactId}
          and (channel, value_normalized) in (values ${pairs})`),
    );
    permissions = await applyImportPermissions(tx, {
      organizationId,
      importJobId: job.id,
      importRowId: rowId,
      sourceRowNumber: rowNumber,
      channels: channelRows.map((c) => ({ contactChannelId: c.id, channel: c.channel })),
      rowEvidence: data.permissionEvidence
        ? {
            purpose: data.permissionEvidence.purpose,
            legalBasis: data.permissionEvidence.legalBasis,
            capturedAt: data.permissionEvidence.capturedAt,
            evidence: data.permissionEvidence.evidence,
          }
        : null,
      attestation,
    });
  }

  return { status: 'committed', contactId, companyId, dealId, permissions };
}

async function consolidateActivityRow(
  tx: Tx,
  organizationId: string,
  job: JobRow,
  rowId: string,
  rowNumber: number,
  candidate: ActivityCandidate,
  keyring: SuppressionKeyring | null,
): Promise<RowOutcome> {
  const activity = candidate.activity;
  if (!activity) return { status: 'invalid' };
  // Gate anti-ressurreição (Etapa 2.7c-2): antes de resolveContact e de
  // qualquer escrita em timeline_events.
  const suppressed = await isErasureSuppressed(tx, organizationId, keyring, {
    emails: activity.contactRef.emails,
    phones: activity.contactRef.phones,
    externalRefs: activity.contactRef.externalId
      ? [{ dataSourceId: job.data_source_id, externalId: activity.contactRef.externalId }]
      : [],
  });
  if (suppressed)
    return {
      status: 'erasure_suppressed',
      extraIssues: [{ level: 'row', code: 'erasure_suppressed' }],
    };
  const contactRes = await resolveContact(tx, job.data_source_id, activity.contactRef);
  if (contactRes.kind === 'conflict')
    return {
      status: 'conflict',
      extraIssues: [
        {
          level: 'row',
          code: 'identity_conflict',
          detail: `contactos distintos para as chaves da linha: ${contactRes.ids.join(', ')}`,
        },
      ],
    };
  if (contactRes.kind === 'none')
    return {
      status: 'invalid',
      extraIssues: [{ level: 'row', code: 'contact_not_found' }],
    };
  const contactId = contactRes.id;

  let dealId: string | null = null;
  if (activity.dealExternalId) {
    const rows = rowsOf<{ deal_id: string | null }>(
      await tx.execute(sql`
        select deal_id from app.external_refs
        where data_source_id = ${job.data_source_id} and entity_type = 'deal'
          and external_id = ${activity.dealExternalId}`),
    );
    dealId = rows[0]?.deal_id ?? null;
  }

  const dedupKey = eventDedupKey({
    dataSourceId: job.data_source_id,
    sourceRef: activity.sourceRef,
    contactId,
    type: activity.type,
    occurredAt: activity.occurredAt,
    summary: activity.summary,
    body: activity.body,
  });
  await tx.execute(sql`
    insert into app.timeline_events
      (organization_id, contact_id, deal_id, type, direction, occurred_at,
       occurred_at_assumed_tz, author, summary, body, source, source_ref,
       import_job_id, source_row_number, import_row_id, dedup_key, raw)
    values (${organizationId}, ${contactId}, ${dealId}, ${activity.type},
            ${activity.direction}, ${activity.occurredAt}::timestamptz,
            ${activity.occurredAtAssumedTz}, ${activity.author}, ${activity.summary},
            ${activity.body}, 'csv_import', ${activity.sourceRef}, ${job.id},
            ${rowNumber}, ${rowId}, ${dedupKey},
            ${JSON.stringify(candidate.raw)}::jsonb)
    on conflict (organization_id, dedup_key) do nothing`);
  return { status: 'committed', contactId, dealId };
}

/* ------------------------------------------------------------------ */
/* Orquestração (§12.11)                                               */
/* ------------------------------------------------------------------ */

class StaleJobStateError extends Error {
  constructor() {
    super('import job fora de queued na transição condicional');
    this.name = 'StaleJobStateError';
  }
}

function pgCode(e: unknown): string | undefined {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.cause?.code ?? err?.code;
}

export interface ProcessImportOptions {
  /** Última tentativa da fila: esgotadas as retentativas, falha vira definitiva. */
  isLastAttempt?: boolean;
  /** Somente testes: segura a transação de consolidação aberta (simula queda). */
  holdTransactionMs?: number;
  /** Keyring de supressão (Etapa 2.7c-2): obrigatório — sem ele, fail-closed. */
  keyring?: SuppressionKeyring | null;
  /** Somente testes: lança a exceção informada após adquirir os locks e antes
   * de qualquer linha (simula queda com rollback real, sem privilégios admin). */
  failAfterLocks?: Error;
}

/**
 * Processa uma entrega da fila `retorna-import`. O payload é dado não
 * confiável: `organizationId` só abre o contexto; o job recarregado sob RLS é
 * a única autoridade (§12.10). Retorna o desfecho — erros transitórios são
 * lançados para a fila tentar de novo; desfechos definitivos retornam.
 */
export async function processImport(
  db: Database,
  payload: ImportJobPayload,
  opts: ProcessImportOptions = {},
): Promise<ProcessImportOutcome> {
  const { importJobId, organizationId } = payload;
  let phase: 'reading' | 'consolidation' = 'reading';
  try {
    // [2.7c-2] Fail-closed: sem keyring válido, nenhuma importação consolida.
    requireKeyring(opts.keyring ?? null);
    const staged = await stageImport(db, organizationId, importJobId);
    if (staged.kind === 'not_found') return { status: 'job_not_found' };
    if (staged.kind === 'duplicate') return { status: 'duplicate' };
    if (staged.kind === 'not_queued')
      return { status: 'already_terminal', jobStatus: staged.jobStatus };
    if (staged.kind === 'structural_error') {
      await markImportFailed(db, organizationId, importJobId, 'reading', staged.code);
      return { status: 'failed', stage: 'reading', reason: staged.code };
    }

    phase = 'consolidation';
    const idem = await runIdempotent(db, IMPORT_QUEUE_SCOPE, importJobId, async (tx) => {
      // runIdempotent não conhece tenancy: o contexto é definido dentro da
      // própria transação, como faz withTenant.
      await tx.execute(sql`select set_config('app.organization_id', ${organizationId}, true)`);
      const job = await loadJob(tx, importJobId);
      if (!job) throw new StaleJobStateError();
      const transition = rowsOf<{ id: string }>(
        await tx.execute(sql`
            update app.import_jobs set status = 'processing', updated_at = now()
            where id = ${importJobId} and status = 'queued' returning id`),
      );
      if (transition.length === 0) throw new StaleJobStateError();

      // Atestados do job (§12.8): o worker só lê os já gravados pela web;
      // nunca os cria nem os valida por conta própria.
      const attestations: CoveringAttestation[] = rowsOf<{
        id: string;
        row_scope: unknown;
        channels: string[];
        purpose: string;
        legal_basis: string;
        attested_at: Date | string;
      }>(
        await tx.execute(sql`
            select id, row_scope, channels, purpose, legal_basis, attested_at
            from app.permission_attestations where import_job_id = ${importJobId}
            order by attested_at, id`),
      ).map((a) => ({
        id: a.id,
        channels: a.channels,
        purpose: a.purpose,
        legalBasis: a.legal_basis,
        attestedAt: new Date(a.attested_at).toISOString(),
        rowScope: a.row_scope,
      }));
      const permissionTotals = { granted: 0, alreadyReflected: 0, blockedByRevocation: 0 };

      const pending = rowsOf<{
        id: string;
        row_number: number;
        normalized: CanonicalCandidate;
        errors: Issue[];
      }>(
        await tx.execute(sql`
            select id, row_number, normalized, errors from app.import_rows
            where import_job_id = ${importJobId} and status = 'pending'
            order by row_number`),
      );

      // Travas consultivas por chave de identidade, em ordem fixa (§12.11):
      // serializa importações concorrentes que tocam o mesmo contato.
      const lockKeys = new Set<string>();
      const EMPTY_KEYS: IdentityKeys = { externalId: null, emails: [], phones: [] };
      for (const row of pending) {
        const c = row.normalized;
        const keys: IdentityKeys =
          c.kind === 'contacts' ? c.identity : (c.activity?.contactRef ?? EMPTY_KEYS);
        if (keys.externalId) lockKeys.add(`ext:${job.data_source_id}:${keys.externalId}`);
        for (const e of keys.emails) lockKeys.add(`email:${e}`);
        for (const p of keys.phones) lockKeys.add(`phone:${p}`);
      }
      const sortedLockKeys = [...lockKeys].sort();
      // Lotes consecutivos da ordem global ordenada, executados em
      // sequência (await por lote): dentro do lote, ordinality mantém a
      // ordem; entre lotes, a fatia seguinte só começa após a anterior.
      // A aquisição segue a mesma ordem fixa global de antes — é ela que
      // evita deadlock entre importações concorrentes.
      for (const batch of lockKeyBatches(sortedLockKeys)) {
        await tx.execute(sql`
          select pg_advisory_xact_lock(hashtext('import:' || k))
          from unnest(array[${sql.join(
            batch.map((k) => sql`${k}`),
            sql`, `,
          )}]::text[]) with ordinality as t(k, ord)
          order by ord`);
      }

      if (opts.holdTransactionMs) await new Promise((r) => setTimeout(r, opts.holdTransactionMs));
      // Somente testes (2.7c-2, cenário 10): abort após os locks, antes das
      // linhas — o rollback desfaz a transação inteira (sem chave de
      // idempotência, job segue queued) e a reentrega re-executa o gate.
      if (opts.failAfterLocks) throw opts.failAfterLocks;

      // Estados finais das linhas gravados em lotes multi-row ao fim do
      // laço (mesma transação: ninguém fora dela enxerga estado parcial, e
      // falha em qualquer linha aborta tudo como antes). Antes era 1 update
      // por linha; agora 1 query a cada ROW_OUTCOME_BATCH_SIZE linhas.
      const ROW_OUTCOME_BATCH_SIZE = 500;
      interface FinalRow {
        id: string;
        status: string;
        contactId: string | null;
        companyId: string | null;
        dealId: string | null;
        errors: Issue[];
        suppressed: boolean;
      }
      const finalRows: FinalRow[] = [];
      for (const row of pending) {
        const candidate = row.normalized;
        const outcome =
          candidate.kind === 'contacts'
            ? await consolidateContactRow(
                tx,
                organizationId,
                job,
                row.id,
                row.row_number,
                candidate,
                attestations,
                opts.keyring ?? null,
              )
            : await consolidateActivityRow(
                tx,
                organizationId,
                job,
                row.id,
                row.row_number,
                candidate,
                opts.keyring ?? null,
              );
        const errors = outcome.extraIssues ? [...row.errors, ...outcome.extraIssues] : row.errors;
        if (outcome.permissions) {
          permissionTotals.granted += outcome.permissions.granted;
          permissionTotals.alreadyReflected += outcome.permissions.alreadyReflected;
          permissionTotals.blockedByRevocation += outcome.permissions.blockedByRevocation;
        }
        if (outcome.status === 'erasure_suppressed') {
          // [2.7c-2] Linha bloqueada: limpa o conteúdo de staging na mesma
          // transação (raw NOT NULL → '{}'; normalized anulável → NULL).
          // Os erros são SÓ o código de supressão (§2): questões de campo
          // do staging não sobrevivem — a linha não carrega mais conteúdo.
          finalRows.push({
            id: row.id,
            status: 'erasure_suppressed',
            contactId: null,
            companyId: null,
            dealId: null,
            errors: outcome.extraIssues ?? [],
            suppressed: true,
          });
        } else {
          finalRows.push({
            id: row.id,
            status: outcome.status,
            contactId: outcome.contactId ?? null,
            companyId: outcome.companyId ?? null,
            dealId: outcome.dealId ?? null,
            errors,
            suppressed: false,
          });
        }
      }
      for (let i = 0; i < finalRows.length; i += ROW_OUTCOME_BATCH_SIZE) {
        const chunk = finalRows.slice(i, i + ROW_OUTCOME_BATCH_SIZE);
        const normal = chunk.filter((r) => !r.suppressed);
        const suppressedRows = chunk.filter((r) => r.suppressed);
        if (normal.length > 0) {
          const values = sql.join(
            normal.map(
              (r) =>
                sql`(${r.id}::uuid, ${r.status}, ${r.contactId}::uuid, ${r.companyId}::uuid, ${r.dealId}::uuid, ${JSON.stringify(r.errors)}::jsonb)`,
            ),
            sql`, `,
          );
          await tx.execute(sql`
            update app.import_rows r
            set status = v.status, contact_id = v.contact_id,
                company_id = v.company_id, deal_id = v.deal_id, errors = v.errors
            from (values ${values}) as v(id, status, contact_id, company_id, deal_id, errors)
            where r.id = v.id`);
        }
        if (suppressedRows.length > 0) {
          const values = sql.join(
            suppressedRows.map((r) => sql`(${r.id}::uuid, ${JSON.stringify(r.errors)}::jsonb)`),
            sql`, `,
          );
          await tx.execute(sql`
            update app.import_rows r
            set status = 'erasure_suppressed', contact_id = null, company_id = null,
                deal_id = null, errors = v.errors,
                raw = '{}'::jsonb, normalized = null
            from (values ${values}) as v(id, errors)
            where r.id = v.id`);
        }
      }

      const counts = await countRowsByStatus(tx, importJobId);
      const limitations = [...staged.limitations];
      if (permissionTotals.blockedByRevocation > 0)
        limitations.push('permission_blocked_by_revocation');
      const stats = statsFromCounts(job, counts, limitations, permissionTotals, {
        ignoredColumns: staged.ignoredColumns,
        discardedColumns: staged.discardedColumns,
      });
      // `completed` é estrito (§12.11): qualquer pendência aborta tudo.
      if (stats.pending !== 0) throw new StaleJobStateError();
      await tx.execute(sql`
          update app.import_jobs
          set status = 'completed', stats = ${JSON.stringify(stats)}::jsonb,
              row_count = coalesce(row_count, ${stats.totalRows}),
              completed_at = now(), updated_at = now()
          where id = ${importJobId} and status = 'processing'`);
      await recordAudit(tx, {
        organizationId,
        actor: { type: 'system' },
        action: 'import.completed',
        entityType: 'import_job',
        entityId: importJobId,
        metadata: {
          committed: stats.committed,
          invalid: stats.invalid,
          conflict: stats.conflict,
          duplicate_in_file: stats.duplicateInFile,
          skipped: stats.skipped,
          erasure_suppressed: stats.erasureSuppressed,
        },
      });
      // G1 (2.7c-3b): conclusão com linhas suprimidas pelo gate — registra
      // a intenção `gate` NA MESMA transação, pela função controlada
      // (o worker não tem INSERT em file_purge_intents). `recorded` /
      // `already_exists` ⇒ segue; recusa ⇒ log e segue (a conclusão não
      // aborta — o reconciliador completa depois). Erro de execução
      // (ex.: função inexistente) propaga: fail-closed (ordem
      // migrate-antes-do-deploy, plano §4).
      if (stats.erasureSuppressed > 0) {
        const gate = await tx.execute<{ outcome: { outcome: string } }>(sql`
          select app.record_gate_purge_intent(${importJobId}::uuid) as outcome`);
        const gateOutcome = gate.rows[0]?.outcome?.outcome;
        if (gateOutcome !== 'recorded' && gateOutcome !== 'already_exists') {
          console.info(
            JSON.stringify({
              event: 'import.gate_purge_intent_refused',
              organizationId,
              importJobId,
              outcome: gateOutcome ?? 'unknown',
              erasureSuppressed: stats.erasureSuppressed,
            }),
          );
        }
      }
      return { stats };
    });
    if (idem.status === 'duplicate') return { status: 'duplicate' };
    return { status: 'completed', stats: idem.result.stats };
  } catch (e) {
    if (e instanceof StaleJobStateError) throw new ImportError('concurrent_modification');
    const code = pgCode(e);
    if (code === '23505' || code === '40P01' || code === '40001')
      throw new ImportError('concurrent_modification');
    if (opts.isLastAttempt) {
      // Erro do gate/keyring (2.7c-2) é falha de consolidação mesmo antes do
      // staging; demais erros usam a fase corrente.
      const stage = e instanceof SuppressionError ? 'consolidation' : phase;
      await markImportFailed(
        db,
        organizationId,
        importJobId,
        stage,
        e instanceof Error ? e.name : 'unknown_error',
      );
      return {
        status: 'failed',
        stage,
        reason: e instanceof Error ? e.name : 'unknown_error',
      };
    }
    throw e;
  }
}
