import { listMembers } from '@retorna/core/tenancy';
import { AppShell, PageTitle } from '../../../components/app/app-shell';
import { OrgHomeView } from '../../../components/app/org-home-view';
import { requireMemberPage } from '../../../lib/auth/page';
import { getDb } from '../../../lib/db';

export const dynamic = 'force-dynamic';

export default async function OrgHomePage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { user, role, organization } = await requireMemberPage(orgId, `/o/${orgId}`);
  const { members } = await listMembers(getDb(), user, { organizationId: orgId });
  return (
    <AppShell email={user.email} org={organization} active="inicio">
      <PageTitle title={organization.name} intro="Visão geral da organização." />
      <OrgHomeView orgId={orgId} role={role} memberCount={members.length} />
    </AppShell>
  );
}
