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
          <a href="/cadastro" className="font-semibold text-petroleo hover:underline">
            Criar conta
          </a>
        </>
      }
    >
      <LoginForm next={safeNextPath(next)} />
    </AuthShell>
  );
}
