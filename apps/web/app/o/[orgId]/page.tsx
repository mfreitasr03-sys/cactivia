import { listMembers } from '@retorna/core/tenancy';
import { listContacts } from '@retorna/core/records';
import { listImports } from '@retorna/core/imports';
import { listRecoveryLists } from '@retorna/core/recovery';
import { AppShell, PageTitle } from '../../../components/app/app-shell';
import { OrgHomeView } from '../../../components/app/org-home-view';
import { requireMemberPage } from '../../../lib/auth/page';
import { getDb } from '../../../lib/db';

export const dynamic = 'force-dynamic';

/**
 * Início da organização: resumo real e barato — total de contatos, última
 * importação e listas de reativação com quantos podem ser abordados na
 * lista calculada mais recente. Nenhum número inventado: sem dado, a tela
 * diz que ainda não há.
 */
export default async function OrgHomePage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { user, role, organization } = await requireMemberPage(orgId, `/o/${orgId}`);
  const db = getDb();
  const member = { organizationId: orgId, userId: user.id };
  const [{ members }, contacts, imports, lists] = await Promise.all([
    listMembers(db, user, { organizationId: orgId }),
    listContacts(db, member, { page: 1, pageSize: 1 }),
    listImports(db, member),
    listRecoveryLists(db, member),
  ]);
  const lastImport = imports[0] ?? null;
  const latestCalculated =
    lists
      .filter((l) => l.lastCalculatedAt)
      .sort((a, b) => (b.lastCalculatedAt ?? '').localeCompare(a.lastCalculatedAt ?? ''))[0] ??
    null;
  return (
    <AppShell email={user.email} org={organization} active="inicio">
      <PageTitle title={organization.name} intro="Visão geral da organização." />
      <OrgHomeView
        orgId={orgId}
        role={role}
        memberCount={members.length}
        timeZone={organization.timezone}
        contactTotal={contacts.total}
        lastImport={
          lastImport
            ? {
                jobId: lastImport.jobId,
                sourceName: lastImport.sourceName,
                status: lastImport.status,
                createdAt: lastImport.createdAt,
                rowsImported: lastImport.rowsImported,
                rowsTotal: lastImport.rowsTotal,
              }
            : null
        }
        listCount={lists.length}
        latestList={
          latestCalculated
            ? {
                id: latestCalculated.id,
                name: latestCalculated.name,
                eligible: latestCalculated.counts.eligible,
                total: latestCalculated.counts.total,
                lastCalculatedAt: latestCalculated.lastCalculatedAt,
              }
            : null
        }
      />
    </AppShell>
  );
}
