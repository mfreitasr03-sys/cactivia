'use client';

import { useFormStatus } from 'react-dom';
import type { ReactNode } from 'react';

function SubmitButton({ className }: { className: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending || undefined} className={className}>
      {pending ? 'Buscando…' : 'Buscar'}
    </button>
  );
}

/**
 * Busca por GET com feedback no botão. A caixa é remontada quando o termo
 * da URL muda (`key` no input, em quem chama): ao voltar pelo navegador,
 * o texto exibido volta a ser o da URL, não o da busca anterior.
 */
export function SearchForm({
  action,
  className,
  submitClassName,
  children,
}: {
  action: string;
  className?: string;
  submitClassName: string;
  children: ReactNode;
}) {
  return (
    <form method="get" action={action} role="search" className={className}>
      {children}
      <SubmitButton className={submitClassName} />
    </form>
  );
}
