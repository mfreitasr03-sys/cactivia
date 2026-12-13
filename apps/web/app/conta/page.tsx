import { AccountView } from '../../components/app/account-view';
import { AppShell, PageTitle } from '../../components/app/app-shell';
import { requireSessionPage } from '../../lib/auth/page';

export const metadata = { title: 'Conta' };
export const dynamic = 'force-dynamic';

export default async function ContaPage() {
  const user = await requireSessionPage('/conta', { allowMfaStepUp: true });
  return (
    <AppShell email={user.email} active="conta">
      <PageTitle title="Sua conta" />
      <AccountView email={user.email} />
    </AppShell>
  );
}
