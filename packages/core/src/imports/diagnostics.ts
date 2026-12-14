import { sql } from 'drizzle-orm';
import { withMember, type Database } from '@retorna/db';
import { ImportError } from './errors';
import type { ImportJobStats } from './consolidate';
import type { MemberCtx } from './service';

/**
 * Diagnóstico A10 da importação (PR 2.6b). Somente leitura sobre o que a
 * Etapa 2.5 já persistiu — nenhuma estatística nova é calculada a partir de
 * outra fonte: o resumo vem de `import_jobs.stats` (§12.12) e a qualidade,
 * de `import_rows.errors` agregado. Nenhum dado bruto da linha (raw ou
 * normalized, que contêm dados pessoais) é exposto: apenas número da linha,
 * estado final, códigos e campos dos problemas.
 */

export interface ImportDiagnostics {
  jobId: string;
  kind: string;
  status: string;
  sourceName: string | null;
  createdAt: string;
  completedAt: string | null;
  rowCount: number | null;
  byteSize: number | null;
  /** Estatísticas persistidas na consolidação; null enquanto não há desfecho. */
  stats: ImportJobStats | null;
  /** Etapa da falha (leitura/consolidação), sem detalhes internos. */
  failureStage: string | null;
  /** Limitações registradas pela consolidação (A10), códigos estáveis. */
  limitations: string[];
  /** Detalhe por linha já expurgado pela política de retenção (§12.13). */
  detailPurged: boolean;
  /** Problemas agregados por código e campo, em ordem decrescente. */
  issues: { code: string; field: string | null; count: number }[];
}

interface StatsEnvelope extends ImportJobStats {
  failure_stage?: string;
  purged?: { at: string };
}

export async function getImportDiagnostics(
  db: Database,
  ctx: MemberCtx,
  jobId: string,
): Promise<ImportDiagnostics> {
  return withMember(db, ctx, async (tx) => {
    const { rows } = await tx.execute<{
      kind: string;
      status: string;
      sourceName: string | null;
      createdAt: string;
      completedAt: string | null;
      rowCount: number | null;
      byteSize: number | null;
      stats: StatsEnvelope | null;
    }>(sql`
      select j.kind, j.status, ds.name as "sourceName",
             j.created_at::text as "createdAt", j.completed_at::text as "completedAt",
             j.row_count as "rowCount", j.byte_size::int as "byteSize", j.stats
        from app.import_jobs j
        join app.data_sources ds on ds.id = j.data_source_id
       where j.id = ${jobId}`);
    const job = rows[0];
    if (!job) throw new ImportError('job_not_found');

    const { rows: issueRows } = await tx.execute<{
      code: string;
      field: string | null;
      n: number;
    }>(sql`
      select e->>'code' as code, e->>'field' as field, count(*)::int as n
        from app.import_rows r, jsonb_array_elements(r.errors) e
       where r.import_job_id = ${jobId}
       group by 1, 2
       order by 3 desc, 1 asc`);

    // Jobs sem desfecho têm stats vazio ({}), não um ImportJobStats: só há
    // estatísticas quando totalRows foi persistido pela consolidação/falha.
    const envelope = job.stats && typeof job.stats.totalRows === 'number' ? job.stats : null;
    const stats = envelope;
    return {
      jobId,
      kind: job.kind,
      status: job.status,
      sourceName: job.sourceName,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      rowCount: job.rowCount,
      byteSize: job.byteSize,
      stats: stats
        ? {
            totalRows: stats.totalRows,
            committed: stats.committed,
            invalid: stats.invalid,
            conflict: stats.conflict,
            duplicateInFile: stats.duplicateInFile,
            skipped: stats.skipped,
            erasureSuppressed: stats.erasureSuppressed ?? 0,
            pending: stats.pending,
            fileSha256: stats.fileSha256,
            byteSize: stats.byteSize,
            limitations: stats.limitations ?? [],
            ignoredColumns: stats.ignoredColumns ?? [],
            discardedColumns: stats.discardedColumns ?? [],
            permissions: stats.permissions,
          }
        : null,
      failureStage: envelope?.failure_stage ?? null,
      limitations: envelope?.limitations ?? [],
      detailPurged: Boolean(envelope?.purged),
      issues: issueRows.map((r) => ({ code: r.code, field: r.field, count: r.n })),
    };
  });
}

export interface ImportProblemRow {
  rowNumber: number;
  status: string;
  issues: { level: string; code: string; field: string | null }[];
}

export interface ImportProblemRowsPage {
  rows: ImportProblemRow[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * Linhas com problema (estado final diferente de `committed` ou com issues),
 * paginadas por número da linha. Sem `raw`/`normalized`: o diagnóstico mostra
 * o que aconteceu com a linha, não o conteúdo pessoal dela.
 */
export async function listImportProblemRows(
  db: Database,
  ctx: MemberCtx,
  jobId: string,
  opts: { page?: number; pageSize?: number } = {},
): Promise<ImportProblemRowsPage> {
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize ?? 20)));
  return withMember(db, ctx, async (tx) => {
    const { rows: found } = await tx.execute<{ id: string }>(sql`
      select id from app.import_jobs where id = ${jobId}`);
    if (!found[0]) throw new ImportError('job_not_found');

    const { rows: countRows } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from app.import_rows
       where import_job_id = ${jobId}
         and (status <> 'committed' or errors <> '[]'::jsonb)`);
    const total = countRows[0]?.n ?? 0;

    const { rows } = await tx.execute<{
      rowNumber: number;
      status: string;
      errors: { level: string; code: string; field?: string }[];
    }>(sql`
      select row_number as "rowNumber", status, errors
        from app.import_rows
       where import_job_id = ${jobId}
         and (status <> 'committed' or errors <> '[]'::jsonb)
       order by row_number asc
       limit ${pageSize} offset ${(page - 1) * pageSize}`);
    return {
      rows: rows.map((r) => ({
        rowNumber: r.rowNumber,
        status: r.status,
        issues: (r.errors ?? []).map((e) => ({
          level: e.level,
          code: e.code,
          field: e.field ?? null,
        })),
      })),
      total,
      page,
      pageSize,
    };
  });
}
