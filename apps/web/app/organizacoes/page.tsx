import { AppShell, PageTitle } from '../../components/app/app-shell';
import { OrganizationsView } from '../../components/app/organizations-view';
import { requireSessionPage } from '../../lib/auth/page';
import { getDb } from '../../lib/db';
import { getEnv } from '../../lib/env';
import { listMyOrganizations } from '../../lib/organizations';

export const metadata = { title: 'Organizações' };
export const dynamic = 'force-dynamic';

export default async function OrganizacoesPage() {
  const user = await requireSessionPage('/organizacoes');
  const organizations = await listMyOrganizations(getDb(), user.id);
  const canCreate = getEnv().ORG_CREATION_ALLOWED_EMAILS.includes(user.email);
  return (
    <AppShell email={user.email} active="organizacoes">
      <PageTitle
        title="Organizações"
        intro="Cada empresa cliente é uma organização, com dados e equipe separados."
      />
      <OrganizationsView organizations={organizations} canCreate={canCreate} />
    </AppShell>
  );
}
