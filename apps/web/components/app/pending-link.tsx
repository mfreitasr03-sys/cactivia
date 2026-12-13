'use client';

import Link, { useLinkStatus } from 'next/link';
import type { ReactNode } from 'react';

/**
 * Link de navegação interna do produto: navegação SPA com feedback
 * imediato de clique (indicador + texto "Carregando…" para leitor de
 * tela e para quem usa movimento reduzido, em que o giro é lento).
 * Toda navegação interna usa este componente — `<a href>` recarrega a
 * página inteira (HTML + JS + tema + sessão) a cada toque, e `Link`
 * comum não sinaliza o clique em tela lenta, virando toque repetido.
 *
 * Prefetch no padrão automático do Next (sem `prefetch`): em rota
 * dinâmica ele baixa só o esqueleto de carregamento e o layout
 * compartilhado, não o RSC completo. Forçar prefetch completo baixaria
 * a página inteira de cada link visível — todas as rotas da casca,
 * cada linha de lista e cada organização — gastando rede e servidor
 * com destinos que talvez nunca sejam abertos. Só passar `prefetch`
 * explicitamente onde houver motivo medido.
 *
 * Exceção deliberada: links de recuperação para `/` (erro de segmento,
 * convite inválido, 404) usam `<a href="/">` com recarga total, para
 * sair de qualquer estado quebrado do cliente em vez de navegar por
 * cima dele.
 */
function PendingIndicator() {
  const { pending } = useLinkStatus();
  if (!pending) return null;
  return (
    <>
      <span
        aria-hidden="true"
        className="indicador-carregando ml-2 inline-block h-4 w-4 shrink-0 rounded-full border-2 border-current border-t-transparent align-[-2px] opacity-70"
      />
      <span className="sr-only" role="status">
        Carregando…
      </span>
    </>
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
  prefetch,
  children,
}: {
  href: string;
  className?: string;
  ariaLabel?: string;
  ariaCurrent?: 'page';
  title?: string;
  /** Sem valor = padrão automático do Next (só esqueleto/layout). */
  prefetch?: boolean | null;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      prefetch={prefetch}
      className={className}
      aria-label={ariaLabel}
      aria-current={ariaCurrent}
      title={title}
    >
      <PendingContent>{children}</PendingContent>
    </Link>
  );
}
