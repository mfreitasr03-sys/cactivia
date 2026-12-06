import { AuthShell } from '../../components/auth/auth-shell';
import { SignupForm } from '../../components/auth/signup-form';

export const metadata = { title: 'Criar conta' };

export default function CadastroPage() {
  return (
    <AuthShell
      title="Criar conta"
      intro="Você confirma o e-mail e já pode entrar. Recebeu um convite? Abra o link dele primeiro."
      footer={
        <>
          Já tem conta?{' '}
          <a href="/entrar" className="font-semibold text-petroleo hover:underline">
            Entrar
          </a>
        </>
      }
    >
      <SignupForm />
    </AuthShell>
  );
}
