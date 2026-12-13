import { sql } from 'drizzle-orm';
import { withMember, type Database } from '@retorna/db';

export interface OrgHomeSummary {
  memberCount: number;
  contactTotal: number;
  listCount: number;
  lastImport: {
    jobId: string;
    sourceName: string | null;
    status: string;
    createdAt: string;
    rowsImported: number | null;
    rowsTotal: number | null;
  } | null;
  latestList: {
    id: string;
    name: string;
    eligible: number;
    total: number;
    lastCalculatedAt: string | null;
  } | null;
}

type Row = {
  memberCount: number;
  contactTotal: number;
  listCount: number;
  lastImport: OrgHomeSummary['lastImport'];
  latestList: OrgHomeSummary['latestList'];
};

/**
 * Resumo do Início em UMA transação e UMA consulta agregada.
 *
 * Antes a página abria 4 serviços em paralelo (membros, contatos,
 * importações, listas), cada um com sua transação e cerimônia de
 * contexto, buscando listas inteiras para usar uma contagem ou o
 * primeiro item — latência estrutural em toda abertura do app.
 * Os números são exatamente os mesmos de antes:
 * - membros: todas as memberships da organização (como listMembers);
 * - contatos: total da base (como listContacts pageSize 1);
 * - última importação: a mais recente (como listImports[0]);
 * - listas: total de listas e a calculada mais recente com
 *   elegíveis/total das candidatas (como listRecoveryLists).
 * Tudo sob withMember + RLS, escopado à organização do membro.
 */
export async function getOrgHomeSummary(
  db: Database,
  member: { organizationId: string; userId: string },
): Promise<OrgHomeSummary> {
  return withMember(db, member, async (tx) => {
    const { rows } = await tx.execute<Row>(sql`
      select
        (select count(*)::int from app.memberships
          where organization_id = ${member.organizationId}) as "memberCount",
        (select count(*)::int from app.contacts
          where organization_id = ${member.organizationId}) as "contactTotal",
        (select count(*)::int from app.recovery_lists
          where organization_id = ${member.organizationId}) as "listCount",
        (select jsonb_build_object(
                  'jobId', j.id,
                  'sourceName', ds.name,
                  'status', j.status,
                  'createdAt', j.created_at::text,
                  'rowsImported', (j.stats -> 'rows' ->> 'imported')::int,
                  'rowsTotal', (j.stats -> 'rows' ->> 'total')::int)
           from app.import_jobs j
           left join app.data_sources ds on ds.id = j.data_source_id
          where j.organization_id = ${member.organizationId}
          order by j.created_at desc
          limit 1) as "lastImport",
        (select jsonb_build_object(
                  'id', l.id,
                  'name', l.name,
                  'eligible', (select count(*)::int from app.recovery_candidates c
                                where c.list_id = l.id
                                  and c.eligibility_result = 'eligible'),
                  'total', (select count(*)::int from app.recovery_candidates c
                             where c.list_id = l.id),
                  'lastCalculatedAt', l.last_calculated_at::text)
           from app.recovery_lists l
          where l.organization_id = ${member.organizationId}
            and l.last_calculated_at is not null
          order by l.last_calculated_at desc, l.id desc
          limit 1) as "latestList"`);
    const row = rows[0]!;
    return {
      memberCount: row.memberCount,
      contactTotal: row.contactTotal,
      listCount: row.listCount,
      lastImport: row.lastImport,
      latestList: row.latestList
        ? {
            ...row.latestList,
            lastCalculatedAt: row.latestList.lastCalculatedAt
              ? new Date(row.latestList.lastCalculatedAt).toISOString()
              : null,
          }
        : null,
    };
  });
}
