import { PendingLink } from '../../components/app/pending-link';
import { AuthShell } from '../../components/auth/auth-shell';
import { LoginForm } from '../../components/auth/login-form';
import { safeNextPath } from '../../lib/http';

export const metadata = { title: 'Entrar' };

export default async function EntrarPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  return (
    <AuthShell
      title="Entrar"
      intro="Use seu e-mail de trabalho."
      footer={
        <>
          Ainda não tem conta?{' '}
          <PendingLink href="/cadastro" className="font-semibold text-petroleo hover:underline">
            Criar conta
          </PendingLink>
        </>
      }
    >
      <LoginForm next={safeNextPath(next)} />
    </AuthShell>
  );
}
