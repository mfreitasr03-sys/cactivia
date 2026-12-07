import { AuthShell } from '../../components/auth/auth-shell';
import { InviteFlow } from '../../components/auth/invite-flow';

export const metadata = { title: 'Convite' };
export const dynamic = 'force-dynamic';

export default function ConvitePage() {
  return (
    <AuthShell title="Convite para a CactivIA" intro="Entre com o e-mail que recebeu o convite.">
      <InviteFlow />
    </AuthShell>
  );
}
