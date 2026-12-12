'use client';

import Link, { useLinkStatus } from 'next/link';
import type { ReactNode } from 'react';

/**
 * Link com feedback imediato de navegação: ao clicar, o item mostra um
 * indicador de carregamento (e `aria-busy`) enquanto a próxima tela não
 * chega — sem apagar a lista nem a navegação. Sem isso, abrir um detalhe
 * lento parecia clique perdido (teste da demo, 3 rodadas).
 */
function PendingIndicator() {
  const { pending } = useLinkStatus();
  if (!pending) return null;
  return (
    <span
      aria-hidden="true"
      className="ml-2 inline-block h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent align-[-2px] opacity-70"
    />
  );
}

function PendingContent({ children }: { children: ReactNode }) {
  const { pending } = useLinkStatus();
  // `contents`: o invólucro não quebra o layout flexível do item clicado;
  // o indicador entra como item irmão enquanto a navegação está pendente.
  return (
    <span aria-busy={pending || undefined} className="contents">
      {children}
      <PendingIndicator />
    </span>
  );
}

export function PendingLink({
  href,
  className,
  ariaLabel,
  ariaCurrent,
  title,
  children,
}: {
  href: string;
  className?: string;
  ariaLabel?: string;
  ariaCurrent?: 'page';
  title?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className={className}
      aria-label={ariaLabel}
      aria-current={ariaCurrent}
      title={title}
    >
      <PendingContent>{children}</PendingContent>
    </Link>
  );
}
