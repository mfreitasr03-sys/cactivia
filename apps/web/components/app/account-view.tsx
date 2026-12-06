import { LogoutButton } from '../auth/logout-button';

export function AccountView({ email }: { email: string }) {
  return (
    <div className="max-w-xl space-y-8">
      <dl className="divide-y divide-linha rounded-[var(--radius-painel)] border border-linha bg-superficie">
        <div className="flex flex-col gap-1 px-5 py-4 sm:flex-row sm:justify-between">
          <dt className="text-tinta-suave">E-mail</dt>
          <dd className="font-semibold">{email}</dd>
        </div>
        <div className="flex flex-col gap-1 px-5 py-4 sm:flex-row sm:justify-between">
          <dt className="text-tinta-suave">Verificação em duas etapas</dt>
          <dd>Disponível em uma próxima etapa</dd>
        </div>
      </dl>
      <div>
        <h2 className="text-lg font-bold">Sessão</h2>
        <p className="mt-1 mb-4 text-tinta-suave">Sair encerra o acesso neste navegador.</p>
        <LogoutButton />
      </div>
    </div>
  );
}
