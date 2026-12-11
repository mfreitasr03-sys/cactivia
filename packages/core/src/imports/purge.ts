import { sql } from 'drizzle-orm';
import { withTenant, type Database, type DbOrTx } from '@retorna/db';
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
 * Registro em auditoria — reconciliação de dois invariantes: a política de
 * `audit_log` (migração 0005) só aceita ator `system` do papel do worker, e
 * as exclusões são do papel de migração; nenhum dos dois pode fazer o papel
 * do outro na mesma transação. O desenho, sem afrouxar nenhuma política:
 *
 * 1. na transação do expurgo (migração), além das exclusões, o job recebe o
 *    marcador durável `stats.purged` com os contadores — atômico com elas;
 * 2. com uma conexão do papel do worker (`auditDb`), cada job marcado e
 *    ainda sem o evento recebe `import.data_purged` em `audit_log`.
 *
 * Se a execução cair entre os passos, a próxima completa o registro (o
 * passo 2 varre todos os marcados, não só os do dia). Sem `auditDb`, o
 * expurgo acontece e o registro fica pendente — nunca o contrário.
 *
 * Idempotência e recuperação: job já expurgado não tem partes nem staging,
 * logo não é mais candidato; uma falha no meio da execução deixa os jobs
 * restantes para a próxima — cada job é atômico.
 */

export const IMPORT_RETENTION_DAYS = 30;

export interface PurgeExpiredImportsOptions {
  retentionDays?: number;
  now?: Date;
  /** Conexão com o papel do worker, para o registro em `audit_log`. */
  auditDb?: Database;
}

export interface PurgedImportJob {
  importJobId: string;
  filesDeleted: number;
  rowsDeleted: number;
}

export interface PurgeExpiredImportsResult {
  jobs: PurgedImportJob[];
  /** Eventos `import.data_purged` gravados nesta execução. */
  auditsRecorded: number;
  /** Eventos `import.erasure_purged` gravados nesta execução (A1, 2.7c-3b). */
  erasurePurgedAuditsRecorded: number;
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
}

export async function purgeExpiredImportData(
  db: Database,
  organizationId: string,
  options: PurgeExpiredImportsOptions = {},
): Promise<PurgeExpiredImportsResult> {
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
      const marker = {
        purged: { at: now, filesDeleted: files, rowsDeleted, retentionDays },
      };
      await tx.execute(sql`
        update app.import_jobs
        set stats = coalesce(stats, '{}'::jsonb) || ${JSON.stringify(marker)}::jsonb
        where id = ${candidate.id}`);
      return { importJobId: candidate.id, filesDeleted: files, rowsDeleted };
    });
    if (purged) jobs.push(purged);
  }

  let auditsRecorded = 0;
  let erasurePurgedAuditsRecorded = 0;
  if (options.auditDb) {
    ({ auditsRecorded, erasurePurgedAuditsRecorded } = await recordPendingPurgeAudits(
      options.auditDb,
      organizationId,
    ));
  }
  return { jobs, auditsRecorded, erasurePurgedAuditsRecorded };
}

/** Registros que F1 nunca apaga (a operação preserva por desenho). */
const PURGE_PRESERVED = [
  'import_jobs',
  'import_declarations',
  'permission_attestations',
  'audit_log',
  'canonicals',
  'idempotency_keys',
] as const;

/**
 * Metadados V4 do evento `import.erasure_purged` (plano §8; mesma forma em
 * S1 e no reconciliador — a duplicação é intencional: o construtor vive
 * aqui para o fluxo do worker e em policy/erasure.ts para o fluxo do
 * usuário, sem ciclo entre os módulos policy/imports).
 */
function erasurePurgedMetadata(input: {
  filesDeleted: number;
  rowsDeleted: number;
  intentsCompleted: number;
  intentsNotApplicable: number;
  purgedAt: string;
}): Record<string, unknown> {
  const nothingToPurge =
    input.filesDeleted === 0 && input.rowsDeleted === 0 && input.intentsCompleted === 0;
  return {
    filesDeleted: input.filesDeleted,
    rowsDeleted: input.rowsDeleted,
    intentsCompleted: input.intentsCompleted,
    intentsNotApplicable: input.intentsNotApplicable,
    purgedAt: input.purgedAt,
    preserved: [...PURGE_PRESERVED],
    justification: nothingToPurge
      ? 'job sem partes nem staging no momento da execução (not_applicable): nada a eliminar; registros preservados'
      : 'expurgo por exclusão (D12 §5): job terminal com intenção pending; bytes eliminados',
  };
}

/**
 * M7 (2.7c-3b): contatos apagados (evento `contact.erased`) sem intenção
 * de expurgo correspondente — sinal de perda de intenção (queda entre D12
 * e o INSERT, ou bug). Instrumento de monitoramento do reconciliador.
 */
export async function findErasedContactsWithoutIntent(
  db: DbOrTx,
  organizationId: string,
): Promise<{ contactId: string; erasedAt: string; requestRef: string | null }[]> {
  return withTenant(db, organizationId, async (tx) =>
    rowsOf<{ contactId: string; erasedAt: string; requestRef: string | null }>(
      await tx.execute(sql`
        select a.entity_id as "contactId", a.created_at as "erasedAt",
               a.metadata ->> 'requestRef' as "requestRef"
          from app.audit_log a
         where a.action = 'contact.erased' and a.entity_type = 'contact'
           and not exists (
             select 1 from app.file_purge_intents i
              where i.erased_contact_id = a.entity_id::uuid
                and i.source = 'erasure')
         order by a.created_at`),
    ),
  );
}

/**
 * Idade da intenção `pending` mais antiga (2.7c-3b): monitoramento do
 * atraso do expurgo (S1 não alcançou, reconciliador pendente).
 */
export async function oldestPendingPurgeIntent(
  db: Database,
  organizationId: string,
): Promise<{ count: number; oldestCreatedAt: string | null }> {
  return withTenant(db, organizationId, async (tx) => {
    const rows = rowsOf<{ count: number; oldestCreatedAt: string | null }>(
      await tx.execute(sql`
        select count(*)::int as count, min(created_at) as "oldestCreatedAt"
          from app.file_purge_intents
         where status = 'pending'`),
    );
    return rows[0] ?? { count: 0, oldestCreatedAt: null };
  });
}

/**
 * Passo 2: grava `import.data_purged` para todo job marcado e sem evento,
 * e `import.erasure_purged` para todo job com o marcador de F1 e sem evento
 * (A1, 2.7c-3b). Retorna os dois contadores. Exportado para o varredor
 * B1/X1 (especificação §5.5 passo 3): o passo 2 do sweep é este
 * reconciliador — nenhuma lógica nova de dedupe deve ser escrita.
 */
export async function recordPendingPurgeAudits(
  db: Database,
  organizationId: string,
): Promise<{ auditsRecorded: number; erasurePurgedAuditsRecorded: number }> {
  const marked = await withTenant(db, organizationId, async (tx) =>
    rowsOf<{ id: string; purged: PurgedImportJob & { at: string; retentionDays: number } }>(
      await tx.execute(sql`
        select id, stats -> 'purged' as purged from app.import_jobs
        where stats -> 'purged' is not null order by id`),
    ),
  );
  let recorded = 0;
  for (const job of marked) {
    const done = await withTenant(db, organizationId, async (tx) => {
      // Trava da linha do job: duas execuções concorrentes do passo 2 se
      // serializam aqui — quem chega depois enxerga o evento já gravado e
      // não duplica (a coluna selecionada é uma das que o worker pode
      // atualizar, requisito do FOR UPDATE com grants por coluna).
      const locked = rowsOf<{ stats: unknown }>(
        await tx.execute(sql`
          select stats from app.import_jobs where id = ${job.id} for update`),
      );
      if (locked.length === 0) return false;
      const existing = rowsOf<{ n: number }>(
        await tx.execute(sql`
          select count(*)::int as n from app.audit_log
          where action = 'import.data_purged' and entity_type = 'import_job'
            and entity_id = ${job.id}`),
      );
      if (existing[0]!.n > 0) return false;
      await recordAudit(tx, {
        organizationId,
        actor: { type: 'system' },
        action: 'import.data_purged',
        entityType: 'import_job',
        entityId: job.id,
        metadata: {
          filesDeleted: job.purged.filesDeleted,
          rowsDeleted: job.purged.rowsDeleted,
          retentionDays: job.purged.retentionDays,
          purgedAt: job.purged.at,
        },
      });
      return true;
    });
    if (done) recorded += 1;
  }

  // A1 (2.7c-3b): jobs com o marcador stats->'file_purge' (F1) e sem o
  // evento `import.erasure_purged` recebem o evento — mesmo padrão (trava
  // FOR UPDATE + dedupe por consulta ao evento; ator system via worker).
  const filePurged = await withTenant(db, organizationId, async (tx) =>
    rowsOf<{
      id: string;
      filePurge: {
        at: string;
        filesDeleted: number;
        rowsDeleted: number;
        intentsCompleted: number;
        intentsNotApplicable: number;
      };
    }>(
      await tx.execute(sql`
        select id, stats -> 'file_purge' as "filePurge" from app.import_jobs
        where stats -> 'file_purge' is not null order by id`),
    ),
  );
  let erasureRecorded = 0;
  for (const job of filePurged) {
    const done = await withTenant(db, organizationId, async (tx) => {
      const locked = rowsOf<{ stats: unknown }>(
        await tx.execute(sql`
          select stats from app.import_jobs where id = ${job.id} for update`),
      );
      if (locked.length === 0) return false;
      const existing = rowsOf<{ n: number }>(
        await tx.execute(sql`
          select count(*)::int as n from app.audit_log
          where action = 'import.erasure_purged' and entity_type = 'import_job'
            and entity_id = ${job.id}`),
      );
      if (existing[0]!.n > 0) return false;
      await recordAudit(tx, {
        organizationId,
        actor: { type: 'system' },
        action: 'import.erasure_purged',
        entityType: 'import_job',
        entityId: job.id,
        metadata: erasurePurgedMetadata({
          filesDeleted: job.filePurge.filesDeleted,
          rowsDeleted: job.filePurge.rowsDeleted,
          intentsCompleted: job.filePurge.intentsCompleted,
          intentsNotApplicable: job.filePurge.intentsNotApplicable,
          purgedAt: job.filePurge.at,
        }),
      });
      return true;
    });
    if (done) erasureRecorded += 1;
  }
  return { auditsRecorded: recorded, erasurePurgedAuditsRecorded: erasureRecorded };
}
