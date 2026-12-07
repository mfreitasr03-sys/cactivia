import type { ReactNode } from 'react';
import { Brand } from '../ui/brand';

export interface ShellOrg {
  id: string;
  name: string;
}

/** Telas internas: barra superior com a organização atual e navegação; conteúdo alinhado à esquerda. */
export function AppShell({
  email,
  org,
  active,
  children,
}: {
  email: string;
  org?: ShellOrg;
  active: 'organizacoes' | 'inicio' | 'membros' | 'importacoes' | 'contatos' | 'conta';
  children: ReactNode;
}) {
  const tab = (href: string, label: string, key: typeof active) => (
    <a
      href={href}
      aria-current={active === key ? 'page' : undefined}
      className={`border-b-2 px-1 pb-3 text-[0.95rem] font-semibold whitespace-nowrap ${
        active === key
          ? 'border-petroleo text-tinta'
          : 'border-transparent text-tinta-suave hover:text-tinta'
      }`}
    >
      {label}
    </a>
  );
  return (
    <div className="min-h-dvh">
      <header className="border-b border-linha bg-superficie">
        <div className="mx-auto flex max-w-5xl items-center gap-4 px-5 pt-4 pb-3">
          <a href="/" aria-label="CactivIA, início">
            <Brand />
          </a>
          {org ? (
            <div className="flex min-w-0 flex-1 items-center gap-2 border-l border-linha pl-4 sm:flex-none">
              <span className="truncate font-semibold">{org.name}</span>
              <a href="/organizacoes" className="shrink-0 text-sm text-petroleo hover:underline">
                Trocar
              </a>
            </div>
          ) : null}
          <a
            href="/conta"
            className="ml-auto hidden truncate text-sm text-tinta-suave hover:text-tinta sm:block"
            title="Sua conta"
          >
            {email}
          </a>
        </div>
        <nav className="mx-auto flex max-w-5xl gap-6 overflow-x-auto px-5" aria-label="Navegação">
          {org ? (
            <>
              {tab(`/o/${org.id}`, 'Visão geral', 'inicio')}
              {tab(`/o/${org.id}/membros`, 'Membros', 'membros')}
              {tab(`/o/${org.id}/importacoes`, 'Importações', 'importacoes')}
              {tab(`/o/${org.id}/contatos`, 'Contatos', 'contatos')}
            </>
          ) : (
            tab('/organizacoes', 'Organizações', 'organizacoes')
          )}
          {tab('/conta', 'Conta', 'conta')}
        </nav>
      </header>
      <main className="mx-auto max-w-5xl px-5 py-8 sm:py-10">{children}</main>
    </div>
  );
}

export function PageTitle({ title, intro }: { title: string; intro?: ReactNode }) {
  return (
    <div className="mb-8 max-w-2xl">
      <h1 className="text-[1.9rem] leading-tight font-bold">{title}</h1>
      {intro ? <p className="mt-2 text-tinta-suave">{intro}</p> : null}
    </div>
  );
}
