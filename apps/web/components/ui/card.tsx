import type { ReactNode } from 'react';

/**
 * Card base v2: raio de 26px, respiro interno generoso, sombra suave
 * esverdeada no claro e borda de 1px no escuro (token --shadow-cartao).
 */
export function cardClasses(extra = '') {
  return `rounded-[var(--radius-painel)] border border-linha bg-superficie p-5 shadow-cartao ${extra}`;
}

export function Card({
  children,
  className = '',
  ariaLabel,
}: {
  children: ReactNode;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <section aria-label={ariaLabel} className={cardClasses(className)}>
      {children}
    </section>
  );
}
