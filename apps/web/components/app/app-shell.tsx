import type { ReactNode } from 'react';
import { Brand, BrandMark } from '../ui/brand';
import { PendingLink } from './pending-link';
import { ThemeSelector } from './theme-selector';

export interface ShellOrg {
  id: string;
  name: string;
}

type ActiveKey =
  | 'organizacoes'
  | 'inicio'
  | 'reativacao'
  | 'relatorios'
  | 'membros'
  | 'importacoes'
  | 'contatos'
  | 'conta';

interface NavItem {
  key: ActiveKey;
  label: string;
  href: string;
  icon: ReactNode;
  /** Fora da barra inferior do celular (continua na lateral e no Início). */
  hideOnMobile?: boolean;
}

/** Ícones de linha (SVG inline, currentColor), traço simples tipo app de conversa. */
const iconProps = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.9,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  className: 'h-6 w-6',
} as const;

const ICONS: Record<ActiveKey, ReactNode> = {
  inicio: (
    <svg {...iconProps}>
      <path d="M4 11.5 12 4l8 7.5" />
      <path d="M6.5 9.5V20h11V9.5" />
    </svg>
  ),
  importacoes: (
    <svg {...iconProps}>
      <path d="M12 4v10" />
      <path d="m7.5 10.5 4.5 4.5 4.5-4.5" />
      <path d="M4.5 19.5h15" />
    </svg>
  ),
  contatos: (
    <svg {...iconProps}>
      <circle cx="9" cy="8.5" r="3.5" />
      <path d="M3.5 19.5c.8-3 2.9-4.5 5.5-4.5s4.7 1.5 5.5 4.5" />
      <path d="M16 5.6a3.5 3.5 0 0 1 0 5.9" />
      <path d="M17.8 15.3c1.4.7 2.3 2 2.7 4.2" />
    </svg>
  ),
  reativacao: (
    <svg {...iconProps}>
      <path d="M4 6.5h16M4 12h10M4 17.5h7" />
      <path d="m16.5 15.5 2 2 3.5-4" />
    </svg>
  ),
  relatorios: (
    <svg {...iconProps}>
      <path d="M5 20V10M12 20V4M19 20v-7" />
    </svg>
  ),
  membros: (
    <svg {...iconProps}>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20c1-3.4 3.6-5 7-5s6 1.6 7 5" />
    </svg>
  ),
  organizacoes: (
    <svg {...iconProps}>
      <rect x="5" y="4" width="14" height="16" rx="1.5" />
      <path d="M9 8h2M13 8h2M9 12h2M13 12h2M9 16h2M13 16h2" />
    </svg>
  ),
  conta: (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="10" r="3" />
      <path d="M6.2 18.2c1.4-1.9 3.4-2.8 5.8-2.8s4.4.9 5.8 2.8" />
    </svg>
  ),
};

function navItems(org?: ShellOrg): NavItem[] {
  if (!org) {
    return [
      {
        key: 'organizacoes',
        label: 'Organizações',
        href: '/organizacoes',
        icon: ICONS.organizacoes,
      },
      { key: 'conta', label: 'Conta', href: '/conta', icon: ICONS.conta },
    ];
  }
  // Reativação (2.9) entra na barra do celular; Membros sai dela para caber
  // em 5 itens — continua na lateral e pelo Início.
  return [
    { key: 'inicio', label: 'Início', href: `/o/${org.id}`, icon: ICONS.inicio },
    {
      key: 'reativacao',
      label: 'Reativação',
      href: `/o/${org.id}/reativacao`,
      icon: ICONS.reativacao,
    },
    { key: 'contatos', label: 'Contatos', href: `/o/${org.id}/contatos`, icon: ICONS.contatos },
    {
      key: 'importacoes',
      label: 'Importações',
      href: `/o/${org.id}/importacoes`,
      icon: ICONS.importacoes,
    },
    {
      key: 'relatorios',
      label: 'Relatórios',
      href: `/o/${org.id}/relatorios`,
      icon: ICONS.relatorios,
      hideOnMobile: true,
    },
    {
      key: 'membros',
      label: 'Membros',
      href: `/o/${org.id}/membros`,
      icon: ICONS.membros,
      hideOnMobile: true,
    },
    { key: 'conta', label: 'Conta', href: '/conta', icon: ICONS.conta },
  ];
}

/**
 * Casca do app (F1 + mistura v2 fatia 1): simples, tipo app de conversa.
 *
 * - Celular: cabeçalho enxuto (marca + organização + seletor de tema
 *   compacto) e navegação inferior fixa com ícone + rótulo, alvos de
 *   toque grandes; o conteúdo ganha respiro inferior para não ficar
 *   atrás da barra.
 * - Computador (lg+): navegação lateral esquerda com marca, organização,
 *   itens, seletor de tema e e-mail; conteúdo ao lado.
 *
 * API inalterada (email, org, active, children): nenhuma página muda.
 */
export function AppShell({
  email,
  org,
  active,
  children,
}: {
  email: string;
  org?: ShellOrg;
  active: ActiveKey;
  children: ReactNode;
}) {
  const items = navItems(org);
  const mobileItems = items.filter((item) => !item.hideOnMobile);
  return (
    <div className="min-h-dvh lg:flex">
      {/* Lateral — só computador */}
      <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 flex-col border-r border-linha bg-superficie px-4 py-5 lg:flex">
        <PendingLink
          href={org ? `/o/${org.id}` : '/organizacoes'}
          ariaLabel="CactivIA, início"
          className="flex min-h-12 items-center px-1"
        >
          <Brand />
        </PendingLink>
        {org ? (
          <div className="mt-5 border-b border-linha pb-4">
            <p className="px-1 font-semibold break-words">{org.name}</p>
            <PendingLink
              href="/organizacoes"
              className="mt-0.5 flex min-h-12 items-center px-1 text-sm text-petroleo hover:underline"
            >
              Trocar de organização
            </PendingLink>
          </div>
        ) : null}
        <nav aria-label="Navegação" className="mt-5 grid gap-1">
          {items.map((item) => {
            const ativo = item.key === active;
            return (
              <PendingLink
                key={item.key}
                href={item.href}
                ariaCurrent={ativo ? 'page' : undefined}
                className={`flex min-h-12 items-center gap-3 rounded-full px-4 text-base font-semibold transition-colors ${
                  ativo
                    ? 'bg-cat-pronto-fundo text-cat-pronto-texto'
                    : 'text-tinta-suave hover:bg-linha/40 hover:text-tinta'
                }`}
              >
                {item.icon}
                {item.label}
              </PendingLink>
            );
          })}
        </nav>
        <div className="mt-auto grid gap-3 border-t border-linha pt-4">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-sm font-semibold">Tema</span>
            <ThemeSelector />
          </div>
          <p className="px-1 text-xs break-words text-tinta-suave">{email}</p>
        </div>
      </aside>

      <div className="min-w-0 flex-1">
        {/* Cabeçalho enxuto — só celular */}
        <header className="sticky top-0 z-10 flex items-center gap-3 border-b border-linha bg-superficie px-4 py-2.5 lg:hidden">
          <PendingLink
            href={org ? `/o/${org.id}` : '/organizacoes'}
            ariaLabel="CactivIA, início"
            className="flex min-h-12 shrink-0 items-center text-petroleo"
          >
            <BrandMark className="h-5 w-14" />
          </PendingLink>
          {org ? (
            <PendingLink
              href="/organizacoes"
              ariaLabel={`Trocar de organização (atual: ${org.name})`}
              title={org.name}
              className="flex min-h-12 min-w-0 flex-1 items-center gap-1 font-semibold"
            >
              <span className="min-w-0 truncate">{org.name}</span>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-tinta-suave"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </PendingLink>
          ) : (
            <span className="min-w-0 flex-1 truncate font-semibold">CactivIA</span>
          )}
          <ThemeSelector compact />
        </header>

        <main className="mx-auto max-w-5xl px-5 pt-6 pb-28 sm:pt-8 lg:py-10">{children}</main>
      </div>

      {/* Navegação inferior — só celular */}
      <nav
        aria-label="Navegação"
        className="fixed inset-x-0 bottom-0 z-10 border-t border-linha bg-superficie pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        <div
          className="grid"
          style={{ gridTemplateColumns: `repeat(${mobileItems.length}, minmax(0, 1fr))` }}
        >
          {mobileItems.map((item) => {
            const ativo = item.key === active;
            return (
              <PendingLink
                key={item.key}
                href={item.href}
                ariaCurrent={ativo ? 'page' : undefined}
                className="flex min-h-14 items-stretch justify-center py-1.5"
              >
                <span
                  className={`flex w-full flex-col items-center justify-center gap-0.5 rounded-full text-[0.625rem] leading-tight font-semibold tracking-[-0.02em] transition-colors [&>svg]:h-5 [&>svg]:w-5 ${
                    ativo ? 'bg-cat-pronto-fundo text-cat-pronto-texto' : 'text-tinta-suave'
                  }`}
                >
                  {item.icon}
                  <span className="max-w-full whitespace-nowrap">{item.label}</span>
                </span>
              </PendingLink>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

export function PageTitle({ title, intro }: { title: string; intro?: ReactNode }) {
  return (
    <div className="mb-8 max-w-2xl">
      <h1 className="text-titulo font-extrabold">{title}</h1>
      {intro ? <p className="mt-2 text-base text-tinta-suave">{intro}</p> : null}
    </div>
  );
}
