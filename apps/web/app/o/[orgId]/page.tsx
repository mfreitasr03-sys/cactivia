import { AppShell } from '../../../components/app/app-shell';
import { OrgHomeView } from '../../../components/app/org-home-view';
import { requireMemberPage } from '../../../lib/auth/page';
import { getDb } from '../../../lib/db';
import { getOrgHomeSummary } from '../../../lib/home-summary';

export const dynamic = 'force-dynamic';

/**
 * Início da organização: resumo real e barato — total de contatos, última
 * importação e listas de reativação com quantos podem ser abordados na
 * lista calculada mais recente. Nenhum número inventado: sem dado, a tela
 * diz que ainda não há. O resumo vem de uma consulta agregada
 * (home-summary), não de quatro serviços com listas inteiras.
 */
export default async function OrgHomePage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { user, role, organization } = await requireMemberPage(orgId, `/o/${orgId}`);
  const summary = await getOrgHomeSummary(getDb(), { organizationId: orgId, userId: user.id });
  return (
    <AppShell email={user.email} org={organization} active="inicio">
      <OrgHomeView
        orgId={orgId}
        role={role}
        memberCount={summary.memberCount}
        timeZone={organization.timezone}
        contactTotal={summary.contactTotal}
        lastImport={summary.lastImport}
        listCount={summary.listCount}
        latestList={summary.latestList}
      />
    </AppShell>
  );
}
