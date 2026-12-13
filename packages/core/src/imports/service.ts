// Uso aprovado de withTenant: somente nos caminhos de sistema de
// ensureImportEnqueued/writeEnqueuedAuditOnce (ator `system`, sem usuário),
// ver WITH_TENANT_ALLOWED em eslint.config.mjs. Requisições de usuário usam
// withMember em todas as operações.
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  schema,
  withMember,
  withTenant,
  type Database,
  type MemberRole,
  type Tx,
} from '@retorna/db';
import { QUEUES } from '@retorna/config';
import { recordAudit } from '../audit';
import {
  columnMapSchema,
  inspectCsv,
  IngestionError,
  readCsvRecords,
  LIMITS,
  type ByteSource,
  type ColumnMap,
} from '../ingestion';
import { ImportError, mapImportDbConflicts } from './errors';

/**
 * Serviço web da importação (Etapa 2, PR 2.5b — §12.2, §12.3, §12.9, §12.10).
 * Só rotas e serviços: telas são o PR 2.6 e o processamento é o PR 2.5c.
 * Toda operação de usuário passa por `withMember` (membership ativa revalidada
 * na transação) e pelo RLS; a auditoria vai na mesma transação do efeito.
 */

const PART_MAX_BYTES = schema.IMPORT_FILE_PART_MAX_BYTES;
const MAX_PARTS = schema.IMPORT_FILE_MAX_PARTS;
const IMPORT_ROLES: readonly string[] = schema.IMPORT_ROLES;

export interface MemberCtx {
  organizationId: string;
  userId: string;
}

export interface DeclarationVersion {
  version: string;
  sha256: string;
}

/** Publicador injetável (pg-boss na web; dublê nos testes de falha). */
export type ImportPublisherJob = {
  id: string;
  name: string;
  state: string;
  data: unknown;
};
export interface ImportPublisher {
  send(
    queueName: string,
    data: { importJobId: string; organizationId: string },
    options: { id: string },
  ): Promise<string | null>;
  /**
   * A mensagem com esse id em QUALQUER fila (a PK de pgboss.job é global):
   * é o que permite distinguir “já publicado” de conflito de id com outra fila.
   */
  /**
   * `tx` é a transação já aberta do chamador: a leitura DEVE reusar essa
   * conexão. Ler pelo pool dentro da transação deadlocka quando todas as
   * conexões do pool estão em transações esperando a próxima (auditoria
   * minuciosa 2026-12-13, item 2.1).
   */
  getJobById(id: string, tx?: Tx): Promise<ImportPublisherJob | undefined>;
}

export type EnsureOutcome =
  | 'published'
  | 'published_audit_pending'
  | 'already_published'
  | 'already_published_audit_pending'
  | 'already_advanced'
  | 'queue_failed'
  | 'queue_cancelled'
  | 'inconsistent_completed'
  | 'message_id_conflict'
  | 'publish_unconfirmed'
  | 'refused_no_declaration'
  | 'refused_invalid_state';

export interface EnsureResult {
  outcome: EnsureOutcome;
  messageState?: string;
}

/** Log estruturado: só ids internos e códigos — nunca dados pessoais nem conteúdo. */
function logEvent(event: string, fields: Record<string, unknown>): void {
  console.info(JSON.stringify({ event, ...fields }));
}

function requireImportRole(role: MemberRole): void {
  if (!IMPORT_ROLES.includes(role)) throw new ImportError('forbidden');
}

type JobRow = {
  id: string;
  organizationId: string;
  dataSourceId: string;
  mappingProfileId: string | null;
  kind: string;
  fileSha256: string | null;
  status: string;
};

async function lockJob(tx: Tx, jobId: string): Promise<JobRow> {
  const { rows } = await tx.execute<JobRow>(sql`
    select id, organization_id as "organizationId", data_source_id as "dataSourceId",
           mapping_profile_id as "mappingProfileId", kind, file_sha256 as "fileSha256", status
      from app.import_jobs where id = ${jobId} for update`);
  const job = rows[0];
  if (!job) throw new ImportError('job_not_found');
  return job;
}

async function readJob(tx: Tx, jobId: string): Promise<JobRow> {
  const { rows } = await tx.execute<JobRow>(sql`
    select id, organization_id as "organizationId", data_source_id as "dataSourceId",
           mapping_profile_id as "mappingProfileId", kind, file_sha256 as "fileSha256", status
      from app.import_jobs where id = ${jobId}`);
  const job = rows[0];
  if (!job) throw new ImportError('job_not_found');
  return job;
}

// ---------------------------------------------------------------------------
// Criação do job
// ---------------------------------------------------------------------------

export interface CreateImportInput {
  kind: string;
  dataSourceId?: string;
  sourceName?: string;
  mappingProfileId?: string;
}

export async function createImport(
  db: Database,
  ctx: MemberCtx,
  input: CreateImportInput,
): Promise<{ jobId: string }> {
  if (!(schema.IMPORT_KINDS as readonly string[]).includes(input.kind)) {
    throw new ImportError('invalid_input');
  }
  if (!!input.dataSourceId === !!input.sourceName) throw new ImportError('invalid_input');
  return mapImportDbConflicts(
    withMember(db, ctx, async (tx, member) => {
      requireImportRole(member.role);
      // Quota de uploads simultâneos por org (Pacote B), serializada por
      // trava consultiva para a contagem não furar em criações concorrentes.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${'import-upload:' + ctx.organizationId}))`,
      );
      const uploading = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from app.import_jobs where status = 'uploading'`);
      if (uploading.rows[0]!.n >= LIMITS.maxUploadingJobsPerOrg) {
        throw new ImportError('upload_quota_exceeded');
      }
      let dataSourceId = input.dataSourceId;
      if (!dataSourceId) {
        const name = (input.sourceName ?? '').trim();
        if (!name || name.length > 200) throw new ImportError('invalid_input');
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into app.data_sources (organization_id, type, name, created_by)
          values (${ctx.organizationId}, 'csv', ${name}, ${ctx.userId}) returning id`);
        dataSourceId = rows[0]!.id;
      } else {
        const { rows } = await tx.execute<{ id: string }>(sql`
          select id from app.data_sources where id = ${dataSourceId}`);
        if (!rows[0]) throw new ImportError('invalid_input');
      }
      if (input.mappingProfileId) {
        const { rows } = await tx.execute<{ id: string }>(sql`
          select id from app.mapping_profiles where id = ${input.mappingProfileId}`);
        if (!rows[0]) throw new ImportError('invalid_input');
      }
      const { rows } = await tx.execute<{ id: string }>(sql`
        insert into app.import_jobs
          (organization_id, data_source_id, mapping_profile_id, kind, created_by)
        values (${ctx.organizationId}, ${dataSourceId}, ${input.mappingProfileId ?? null},
                ${input.kind}, ${ctx.userId})
        returning id`);
      const jobId = rows[0]!.id;
      await recordAudit(tx, {
        organizationId: ctx.organizationId,
        actor: { type: 'user', id: ctx.userId },
        action: 'import.created',
        entityType: 'import_job',
        entityId: jobId,
        metadata: { kind: input.kind },
      });
      return { jobId };
    }),
  );
}

// ---------------------------------------------------------------------------
// Upload em partes
// ---------------------------------------------------------------------------

export interface AppendPartResult {
  partNumber: number;
  byteSize: number;
  totalBytes: number;
  partCount: number;
  duplicate: boolean;
}

export async function appendPart(
  db: Database,
  ctx: MemberCtx,
  jobId: string,
  partNumber: number,
  content: Uint8Array,
): Promise<AppendPartResult> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
    throw new ImportError('invalid_input');
  }
  if (content.length < 1) throw new ImportError('invalid_input');
  if (content.length > PART_MAX_BYTES) throw new ImportError('part_too_large');
  const buffer = Buffer.from(content);
  return mapImportDbConflicts(
    withMember(db, ctx, async (tx, member) => {
      requireImportRole(member.role);
      const job = await lockJob(tx, jobId);
      if (job.status !== 'uploading') throw new ImportError('invalid_state');
      const existing = await tx.execute<{ byteSize: number; content: Buffer }>(sql`
        select byte_size as "byteSize", content from app.import_files
         where import_job_id = ${jobId} and part_number = ${partNumber}`);
      const totals = await tx.execute<{ total: number; count: number }>(sql`
        select coalesce(sum(byte_size), 0)::int as total, count(*)::int as count
          from app.import_files where import_job_id = ${jobId}`);
      const { total, count } = totals.rows[0]!;
      const prev = existing.rows[0];
      if (prev) {
        // Reenvio: mesmo conteúdo é idempotente; divergente é conflito (nunca sobrescreve).
        const same =
          prev.byteSize === buffer.length &&
          createHash('sha256').update(prev.content).digest('hex') ===
            createHash('sha256').update(buffer).digest('hex');
        if (!same) throw new ImportError('part_conflict');
        return {
          partNumber,
          byteSize: buffer.length,
          totalBytes: total,
          partCount: count,
          duplicate: true,
        };
      }
      if (total + buffer.length > LIMITS.maxFileBytes) throw new ImportError('file_too_large');
      if (count >= MAX_PARTS) throw new ImportError('upload_quota_exceeded');
      // Quota de bytes em upload da organização (Pacote B): soma das partes
      // de todos os jobs `uploading`, serializada pela mesma trava da criação.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${'import-upload:' + ctx.organizationId}))`,
      );
      const orgBytes = await tx.execute<{ total: number }>(sql`
        select coalesce(sum(f.byte_size), 0)::int as total
          from app.import_files f
          join app.import_jobs j on j.id = f.import_job_id
         where j.status = 'uploading'`);
      if (orgBytes.rows[0]!.total + buffer.length > LIMITS.maxUploadingBytesPerOrg) {
        throw new ImportError('upload_quota_exceeded');
      }
      await tx.execute(sql`
        insert into app.import_files (organization_id, import_job_id, part_number, content, byte_size)
        values (${ctx.organizationId}, ${jobId}, ${partNumber}, ${buffer}, ${buffer.length})`);
      return {
        partNumber,
        byteSize: buffer.length,
        totalBytes: total + buffer.length,
        partCount: count + 1,
        duplicate: false,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// Finalização: hash incremental + contagem, numa passagem sobre as partes
// ---------------------------------------------------------------------------

export interface FinalizeResult {
  fileSha256: string;
  byteSize: number;
  rowCount: number | null;
}

export async function finalizeImport(
  db: Database,
  ctx: MemberCtx,
  jobId: string,
): Promise<FinalizeResult> {
  // Fase de leitura (sem trava): partes em ordem, sem montar o arquivo em memória.
  const { job, parts } = await withMember(db, ctx, async (tx, member) => {
    requireImportRole(member.role);
    const j = await readJob(tx, jobId);
    if (j.status !== 'uploading') throw new ImportError('invalid_state');
    const { rows } = await tx.execute<{ partNumber: number; byteSize: number }>(sql`
      select part_number as "partNumber", byte_size as "byteSize"
        from app.import_files where import_job_id = ${jobId} order by part_number`);
    if (rows.length === 0) throw new ImportError('invalid_input');
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.partNumber !== i + 1) throw new ImportError('invalid_input');
    }
    return { job: j, parts: rows };
  });

  const source: ByteSource = async function* () {
    for (const p of parts) {
      const { rows } = await withMember(db, ctx, async (tx) => {
        return tx.execute<{ content: Buffer }>(sql`
          select content from app.import_files
           where import_job_id = ${jobId} and part_number = ${p.partNumber}`);
      });
      if (rows[0]) yield rows[0].content;
    }
  };

  const hash = createHash('sha256');
  for await (const chunk of source()) hash.update(chunk);
  const fileSha256 = hash.digest('hex');
  const byteSize = parts.reduce((acc, p) => acc + p.byteSize, 0);

  let rowCount: number | null = null;
  try {
    const header = await inspectCsv(source);
    rowCount = 0;
    const records = readCsvRecords(source, header, {
      kind: job.kind as 'contacts' | 'activities',
      dataSourceId: job.dataSourceId,
      importJobId: jobId,
    });
    for (let r = await records.next(); !r.done; r = await records.next()) rowCount++;
  } catch (e) {
    if (e instanceof IngestionError && e.code === 'too_many_rows') {
      // O limite estrutural de linhas é do worker (§12.2); a finalização não o antecipa.
      rowCount = null;
    } else if (e instanceof IngestionError) {
      const code = e.code;
      await mapImportDbConflicts(
        withMember(db, ctx, async (tx) => {
          const j = await lockJob(tx, jobId);
          if (j.status === 'uploading') {
            // A web não tem UPDATE de `stats` (matriz da 0007, preservada): o
            // motivo da falha vai nos metadados do evento de auditoria.
            await tx.execute(sql`
              update app.import_jobs set status = 'failed'
               where id = ${jobId} and status = 'uploading'`);
            await recordAudit(tx, {
              organizationId: ctx.organizationId,
              actor: { type: 'user', id: ctx.userId },
              action: 'import.failed',
              entityType: 'import_job',
              entityId: jobId,
              metadata: { failureStage: 'reading', reason: code },
            });
          }
        }),
      );
      throw new ImportError('invalid_file');
    } else {
      // Erro de infraestrutura (ex.: PostgreSQL transitório) não é erro do
      // arquivo: propaga sem marcar o job como falho.
      throw e;
    }
  }

  // Fase de gravação: trava o job e confere que as partes não mudaram durante a leitura.
  return mapImportDbConflicts(
    withMember(db, ctx, async (tx, member) => {
      requireImportRole(member.role);
      const j = await lockJob(tx, jobId);
      if (j.status !== 'uploading') throw new ImportError('invalid_state');
      const totals = await tx.execute<{ total: number; count: number }>(sql`
        select coalesce(sum(byte_size), 0)::int as total, count(*)::int as count
          from app.import_files where import_job_id = ${jobId}`);
      if (totals.rows[0]!.total !== byteSize || totals.rows[0]!.count !== parts.length) {
        throw new ImportError('concurrent_modification');
      }
      await tx.execute(sql`
        update app.import_jobs
           set file_sha256 = ${fileSha256}, byte_size = ${byteSize}, row_count = ${rowCount}
         where id = ${jobId} and status = 'uploading'`);
      await recordAudit(tx, {
        organizationId: ctx.organizationId,
        actor: { type: 'user', id: ctx.userId },
        action: 'import.finalized',
        entityType: 'import_job',
        entityId: jobId,
        metadata: { byteSize, rowCount },
      });
      return { fileSha256, byteSize, rowCount };
    }),
  );
}

// ---------------------------------------------------------------------------
// Cancelamento (somente durante o upload)
// ---------------------------------------------------------------------------

export async function cancelImport(db: Database, ctx: MemberCtx, jobId: string): Promise<void> {
  await mapImportDbConflicts(
    withMember(db, ctx, async (tx, member) => {
      requireImportRole(member.role);
      const job = await lockJob(tx, jobId);
      if (job.status !== 'uploading') throw new ImportError('invalid_state');
      await tx.execute(sql`update app.import_jobs set status = 'canceled' where id = ${jobId}`);
      await recordAudit(tx, {
        organizationId: ctx.organizationId,
        actor: { type: 'user', id: ctx.userId },
        action: 'import.canceled',
        entityType: 'import_job',
        entityId: jobId,
      });
    }),
  );
}

// ---------------------------------------------------------------------------
// Declaração + enfileiramento
// ---------------------------------------------------------------------------

export interface DeclareInput {
  declarationTextVersion: string;
  columnMap: unknown;
  mappingProfileId?: string;
}

export interface DeclareResult {
  status: 'queued';
  enqueue: EnsureResult;
}

export async function declareImport(
  db: Database,
  publisher: ImportPublisher,
  ctx: MemberCtx,
  jobId: string,
  input: DeclareInput,
  versions: readonly DeclarationVersion[],
): Promise<DeclareResult> {
  // Fail-closed: sem versão aprovada correspondente, nada é registrado.
  const entry = versions.find((v) => v.version === input.declarationTextVersion);
  if (!entry) throw new ImportError('declaration_version_not_approved');
  const parsed = columnMapSchema.safeParse(input.columnMap);
  if (!parsed.success) throw new ImportError('invalid_input');
  const columnMap: ColumnMap = parsed.data;

  await mapImportDbConflicts(
    withMember(db, ctx, async (tx, member) => {
      requireImportRole(member.role);
      const job = await lockJob(tx, jobId);
      if (job.status !== 'uploading' || !job.fileSha256) throw new ImportError('invalid_state');
      await tx.execute(sql`
        insert into app.import_declarations
          (organization_id, import_job_id, file_sha256, mapping_profile_id, column_map,
           declared_by, declarant_role, declaration_text_version, declaration_text_sha256)
        values (${ctx.organizationId}, ${jobId}, ${job.fileSha256},
                ${input.mappingProfileId ?? job.mappingProfileId},
                ${JSON.stringify(columnMap)}::jsonb, ${ctx.userId}, ${member.role},
                ${entry.version}, ${entry.sha256})`);
      await tx.execute(sql`update app.import_jobs set status = 'queued' where id = ${jobId}`);
      await recordAudit(tx, {
        organizationId: ctx.organizationId,
        actor: { type: 'user', id: ctx.userId },
        action: 'import.declared',
        entityType: 'import_job',
        entityId: jobId,
        metadata: { declarationTextVersion: entry.version },
      });
    }),
  );

  const enqueue = await ensureImportEnqueued(db, publisher, ctx, jobId, { recordSignal: true });
  return { status: 'queued', enqueue };
}

// ---------------------------------------------------------------------------
// ensureImportEnqueued — publicação idempotente e recuperação (§12.10)
// ---------------------------------------------------------------------------

function validMessageIdentity(msg: ImportPublisherJob, job: JobRow): boolean {
  if (msg.name !== QUEUES.import.name) return false;
  const data = msg.data as { importJobId?: unknown; organizationId?: unknown } | null;
  return !!data && data.importJobId === job.id && data.organizationId === job.organizationId;
}

/**
 * Grava `import.enqueued` exatamente uma vez: trava a linha do job, confere a
 * existência e insere — tudo na mesma transação (audit_log não tem restrição
 * única aplicável; a serialização é pela linha do job).
 */
async function writeEnqueuedAuditOnce(
  db: Database,
  ctx: { organizationId: string; userId?: string },
  jobId: string,
): Promise<void> {
  const write = async (tx: Tx) => {
    await lockJob(tx, jobId);
    const { rows } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from app.audit_log
       where organization_id = ${ctx.organizationId}
         and action = 'import.enqueued' and entity_id = ${jobId}`);
    if (rows[0]!.n > 0) return;
    await recordAudit(tx, {
      organizationId: ctx.organizationId,
      actor: ctx.userId ? { type: 'user', id: ctx.userId } : { type: 'system' },
      action: 'import.enqueued',
      entityType: 'import_job',
      entityId: jobId,
      metadata: { messageId: jobId },
    });
  };
  if (ctx.userId) {
    await withMember(db, { organizationId: ctx.organizationId, userId: ctx.userId }, write);
  } else {
    await withTenant(db, ctx.organizationId, write);
  }
}

export interface EnsureOptions {
  /** Invocação explícita ou de sistema: sinais (falha/inconsistência) também vão à auditoria. */
  recordSignal?: boolean;
}

/**
 * Garante a publicação da mensagem do job, com `id = importJobId` (a PK de
 * pgboss.job deduplica; `singletonKey` não é usada — na política `standard`
 * ela não garante unicidade, verificado no pg-boss 12.41.0).
 * A decisão e a publicação acontecem sob a trava da linha do job.
 */
export async function ensureImportEnqueued(
  db: Database,
  publisher: ImportPublisher,
  ctx: { organizationId: string; userId?: string },
  jobId: string,
  opts: EnsureOptions = {},
): Promise<EnsureResult> {
  const base = { importJobId: jobId, organizationId: ctx.organizationId };
  let needsAudit = false;

  const decideExisting = async (
    tx: Tx,
    job: JobRow,
    msg: ImportPublisherJob,
  ): Promise<EnsureResult> => {
    if (!validMessageIdentity(msg, job)) {
      logEvent('import_enqueue_inconsistent_completed', {
        ...base,
        reason: 'message_id_conflict',
        messageState: msg.state,
      });
      if (opts.recordSignal) {
        await recordAudit(tx, {
          organizationId: ctx.organizationId,
          actor: ctx.userId ? { type: 'user', id: ctx.userId } : { type: 'system' },
          action: 'import.enqueue_inconsistent',
          entityType: 'import_job',
          entityId: jobId,
          metadata: { reason: 'message_id_conflict' },
        });
      }
      return { outcome: 'message_id_conflict', messageState: msg.state };
    }
    switch (msg.state) {
      case 'created':
      case 'retry':
      case 'active':
        needsAudit = true;
        return { outcome: 'already_published', messageState: msg.state };
      case 'failed':
        logEvent('import_enqueue_failed_detected', { ...base, messageState: msg.state });
        if (opts.recordSignal) {
          await recordAudit(tx, {
            organizationId: ctx.organizationId,
            actor: ctx.userId ? { type: 'user', id: ctx.userId } : { type: 'system' },
            action: 'import.enqueue_failed',
            entityType: 'import_job',
            entityId: jobId,
          });
        }
        return { outcome: 'queue_failed', messageState: msg.state };
      case 'cancelled':
        logEvent('import_enqueue_failed_detected', {
          ...base,
          reason: 'cancelled',
          messageState: msg.state,
        });
        if (opts.recordSignal) {
          await recordAudit(tx, {
            organizationId: ctx.organizationId,
            actor: ctx.userId ? { type: 'user', id: ctx.userId } : { type: 'system' },
            action: 'import.enqueue_failed',
            entityType: 'import_job',
            entityId: jobId,
            metadata: { reason: 'cancelled' },
          });
        }
        return { outcome: 'queue_cancelled', messageState: msg.state };
      case 'completed':
        logEvent('import_enqueue_inconsistent_completed', { ...base, messageState: msg.state });
        if (opts.recordSignal) {
          await recordAudit(tx, {
            organizationId: ctx.organizationId,
            actor: ctx.userId ? { type: 'user', id: ctx.userId } : { type: 'system' },
            action: 'import.enqueue_inconsistent',
            entityType: 'import_job',
            entityId: jobId,
            metadata: { reason: 'completed_while_queued' },
          });
        }
        return { outcome: 'inconsistent_completed', messageState: msg.state };
      default:
        return { outcome: 'publish_unconfirmed', messageState: msg.state };
    }
  };

  const run = async (tx: Tx): Promise<EnsureResult> => {
    const job = await lockJob(tx, jobId);
    if (job.status !== 'queued') {
      const msg = await publisher.getJobById(jobId, tx).catch(() => undefined);
      if (msg && validMessageIdentity(msg, job) && msg.state === 'completed') {
        logEvent('import_enqueue_noop_live', { ...base, reason: 'already_advanced' });
        return { outcome: 'already_advanced', messageState: msg.state };
      }
      return { outcome: 'refused_invalid_state' };
    }
    const decl = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from app.import_declarations where import_job_id = ${jobId}`);
    if (decl.rows[0]!.n === 0) {
      logEvent('import_enqueue_refused', { ...base, reason: 'no_declaration' });
      return { outcome: 'refused_no_declaration' };
    }
    const msg = await publisher.getJobById(jobId, tx).catch(() => undefined);
    if (msg) return decideExisting(tx, job, msg);

    let sentId: string | null;
    try {
      sentId = await publisher.send(
        QUEUES.import.name,
        { importJobId: jobId, organizationId: ctx.organizationId },
        { id: jobId },
      );
    } catch {
      return { outcome: 'publish_unconfirmed' };
    }
    if (sentId === null) {
      const again = await publisher.getJobById(jobId, tx).catch(() => undefined);
      if (!again) return { outcome: 'publish_unconfirmed' };
      return decideExisting(tx, job, again);
    }
    logEvent('import_enqueue_published', base);
    needsAudit = true;
    return { outcome: 'published' };
  };

  const result = ctx.userId
    ? await mapImportDbConflicts(
        withMember(db, { organizationId: ctx.organizationId, userId: ctx.userId }, run),
      )
    : await mapImportDbConflicts(withTenant(db, ctx.organizationId, run));

  if (needsAudit) {
    try {
      await writeEnqueuedAuditOnce(db, ctx, jobId);
    } catch {
      logEvent('import_enqueue_audit_failed', base);
      return {
        outcome:
          result.outcome === 'published'
            ? 'published_audit_pending'
            : 'already_published_audit_pending',
      };
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Reconciliador de `queued` (auditoria Pacote B)
// ---------------------------------------------------------------------------

export interface ReconcileQueuedResult {
  examined: number;
  outcomes: Record<string, number>;
  errors: number;
}

/**
 * Republica importações presas em `queued` cuja mensagem se perdeu (falha
 * entre o commit da declaração e o envio, sem ninguém ler o status depois).
 * Descoberta sem PII pela função controlada `list_queued_imports` (só o
 * worker tem EXECUTE); a republicação é o `ensureImportEnqueued` idempotente
 * de sistema — mensagem existente não duplica, estado avançado não regride.
 * Erro num job não derruba os demais.
 */
export async function reconcileQueuedImports(
  db: Database,
  publisher: ImportPublisher,
  limit = 20,
): Promise<ReconcileQueuedResult> {
  const { rows } = await db.execute<{ organizationId: string; importJobId: string }>(sql`
    select organization_id as "organizationId", import_job_id as "importJobId"
      from app.list_queued_imports(${limit})`);
  const outcomes: Record<string, number> = {};
  let errors = 0;
  for (const row of rows) {
    try {
      const r = await ensureImportEnqueued(
        db,
        publisher,
        { organizationId: row.organizationId },
        row.importJobId,
        { recordSignal: true },
      );
      outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    } catch {
      errors += 1;
      logEvent('import_reconcile_error', {
        importJobId: row.importJobId,
        organizationId: row.organizationId,
      });
    }
  }
  if (rows.length > 0) {
    logEvent('import_reconcile_tick', { examined: rows.length, outcomes, errors });
  }
  return { examined: rows.length, outcomes, errors };
}

// ---------------------------------------------------------------------------
// Listagem (PR 2.6a — tela de importações)
// ---------------------------------------------------------------------------

export interface ImportListItem {
  jobId: string;
  kind: string;
  status: string;
  /** Nome da fonte de dados (o nome do arquivo, quando a fonte foi criada dele). */
  sourceName: string | null;
  createdAt: string;
  completedAt: string | null;
  rowCount: number | null;
  byteSize: number | null;
  hasDeclaration: boolean;
  /** Resumo do resultado, quando o job concluiu e gravou `stats` (PR 2.5c). */
  rowsImported: number | null;
  rowsTotal: number | null;
}

/** Lista as importações da organização do membro, mais recentes primeiro. */
export async function listImports(
  db: Database,
  ctx: MemberCtx,
  limit = 50,
): Promise<ImportListItem[]> {
  return withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<{
      jobId: string;
      kind: string;
      status: string;
      sourceName: string | null;
      createdAt: string;
      completedAt: string | null;
      rowCount: number | null;
      byteSize: number | null;
      hasDeclaration: boolean;
      stats: { rows?: { imported?: number; total?: number } } | null;
    }>(sql`
      select j.id as "jobId", j.kind, j.status,
             ds.name as "sourceName",
             j.created_at::text as "createdAt",
             j.completed_at::text as "completedAt",
             j.row_count as "rowCount", j.byte_size::int as "byteSize",
             exists(select 1 from app.import_declarations d where d.import_job_id = j.id)
               as "hasDeclaration",
             j.stats
        from app.import_jobs j
        left join app.data_sources ds on ds.id = j.data_source_id
       order by j.created_at desc
       limit ${limit}`);
    return rows.map((r) => ({
      jobId: r.jobId,
      kind: r.kind,
      status: r.status,
      sourceName: r.sourceName,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
      rowCount: r.rowCount,
      byteSize: r.byteSize,
      hasDeclaration: r.hasDeclaration,
      rowsImported: r.stats?.rows?.imported ?? null,
      rowsTotal: r.stats?.rows?.total ?? null,
    }));
  });
}

// ---------------------------------------------------------------------------
// Leitura de status
// ---------------------------------------------------------------------------

export interface ImportStatus {
  jobId: string;
  status: string;
  kind: string;
  fileSha256: string | null;
  byteSize: number | null;
  rowCount: number | null;
  hasDeclaration: boolean;
}

export async function getImportStatus(
  db: Database,
  ctx: MemberCtx,
  jobId: string,
): Promise<ImportStatus> {
  return withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<{
      status: string;
      kind: string;
      fileSha256: string | null;
      byteSize: number | null;
      rowCount: number | null;
      hasDeclaration: boolean;
    }>(sql`
      select j.status, j.kind, j.file_sha256 as "fileSha256",
             j.byte_size::int as "byteSize", j.row_count as "rowCount",
             exists(select 1 from app.import_declarations d where d.import_job_id = j.id)
               as "hasDeclaration"
        from app.import_jobs j where j.id = ${jobId}`);
    const r = rows[0];
    if (!r) throw new ImportError('job_not_found');
    return { jobId, ...r };
  });
}
