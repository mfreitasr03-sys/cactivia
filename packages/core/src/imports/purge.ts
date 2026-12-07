import { sql } from 'drizzle-orm';
import { withTenant, type Database } from '@retorna/db';
import { recordAudit } from '../audit';

/**
 * Expurgo administrativo da importação (§12.13, PR 2.5d).
 *
 * Prazo provisório (D3, até PD-13): 30 dias após a conclusão do job,
 * apagam-se as **partes** (`import_files`) e o **staging** (`import_rows`).
 * O prazo é parâmetro (`retentionDays`), não constante de negócio — PD-13
 * pode mudá-lo sem tocar no desenho.
 *
 * Quem executa é a tarefa administrativa (papel de migração), NUNCA a web
 * nem o worker do pipeline: nenhum papel de execução tem `DELETE` (§12.10).
 * A função é escopada por organização e roda cada job na sua transação com o
 * contexto da organização — as políticas `DELETE` existentes confinam o
 * efeito àquela organização, e a linha do job é travada (`FOR UPDATE`) para
 * execuções concorrentes da própria tarefa.
 *
 * O que permanece, por desenho: o `import_jobs` (permanente, sem dados
 * pessoais), declarações, atestados, `audit_log`, os dados canônicos e as
 * chaves de `ops.idempotency_keys` (retenção durável, §12.11 — o expurgo
 * NÃO toca nelas). A origem permanente (`import_job_id` +
 * `source_row_number`) sobrevive; `import_row_id` vira nulo pelas FKs
 * `SET NULL` já definidas (§10.7).
 *
 * Idempotência e recuperação: job já expurgado não tem partes nem staging,
 * logo não é mais candidato; uma falha no meio da execução deixa os jobs
 * restantes para a próxima — cada job é atômico (exclusões + auditoria na
 * mesma transação).
 */

export const IMPORT_RETENTION_DAYS = 30;

export interface PurgeExpiredImportsOptions {
  retentionDays?: number;
  now?: Date;
}

export interface PurgedImportJob {
  importJobId: string;
  filesDeleted: number;
  rowsDeleted: number;
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
}

export async function purgeExpiredImportData(
  db: Database,
  organizationId: string,
  options: PurgeExpiredImportsOptions = {},
): Promise<{ jobs: PurgedImportJob[] }> {
  const retentionDays = options.retentionDays ?? IMPORT_RETENTION_DAYS;
  const now = (options.now ?? new Date()).toISOString();

  const candidates = await withTenant(db, organizationId, async (tx) =>
    rowsOf<{ id: string }>(
      await tx.execute(sql`
        select j.id from app.import_jobs j
        where j.status in ('completed', 'failed', 'canceled')
          and coalesce(j.completed_at, j.updated_at)
              <= ${now}::timestamptz - make_interval(days => ${retentionDays})
          and (exists (select 1 from app.import_files f where f.import_job_id = j.id)
               or exists (select 1 from app.import_rows r where r.import_job_id = j.id))
        order by coalesce(j.completed_at, j.updated_at), j.id`),
    ),
  );

  const jobs: PurgedImportJob[] = [];
  for (const candidate of candidates) {
    const purged = await withTenant(db, organizationId, async (tx) => {
      const locked = rowsOf<{ id: string }>(
        await tx.execute(sql`
          select id from app.import_jobs where id = ${candidate.id} for update`),
      );
      if (locked.length === 0) return null;
      const files = rowsOf<{ n: number }>(
        await tx.execute(sql`
          with d as (delete from app.import_files where import_job_id = ${candidate.id} returning id)
          select count(*)::int as n from d`),
      )[0]!.n;
      const rowsDeleted = rowsOf<{ n: number }>(
        await tx.execute(sql`
          with d as (delete from app.import_rows where import_job_id = ${candidate.id} returning id)
          select count(*)::int as n from d`),
      )[0]!.n;
      if (files + rowsDeleted === 0) return null;
      await recordAudit(tx, {
        organizationId,
        actor: { type: 'system' },
        action: 'import.data_purged',
        entityType: 'import_job',
        entityId: candidate.id,
        metadata: { filesDeleted: files, rowsDeleted, retentionDays },
      });
      return { importJobId: candidate.id, filesDeleted: files, rowsDeleted };
    });
    if (purged) jobs.push(purged);
  }
  return { jobs };
}
