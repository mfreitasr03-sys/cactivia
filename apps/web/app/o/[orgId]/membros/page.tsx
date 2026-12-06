import { listMembers } from '@retorna/core/tenancy';
import { AppShell, PageTitle } from '../../../../components/app/app-shell';
import { MembersView } from '../../../../components/app/members-view';
import { requireMemberPage } from '../../../../lib/auth/page';
import { getDb } from '../../../../lib/db';

export const metadata = { title: 'Membros' };
export const dynamic = 'force-dynamic';

export default async function MembrosPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { user, organization } = await requireMemberPage(orgId, `/o/${orgId}/membros`);
  const { viewerRole, members } = await listMembers(getDb(), user, { organizationId: orgId });
  return (
    <AppShell email={user.email} org={organization} active="membros">
      <PageTitle title="Membros" intro="Quem tem acesso a esta organização e com qual papel." />
      <MembersView orgId={orgId} viewerId={user.id} viewerRole={viewerRole} members={members} />
    </AppShell>
  );
}
