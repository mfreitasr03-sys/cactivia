'use client';

import { useTransition, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { buildSearchHref } from '../../lib/search-ui';

/**
 * Busca com feedback real no botão: o envio é interceptado e a navegação
 * acontece pelo roteador dentro de uma transição, então o estado
 * pendente existe até a tela nova substituir a atual. (Com GET nativo o
 * `pending` nunca ligava e o "Buscando…" não aparecia.) A URL final é a
 * mesma do GET — mesmos parâmetros, mesma ordem — e o Voltar do
 * navegador continua funcionando. A caixa é remontada quando o termo da
 * URL muda (`key` no input, em quem chama): ao voltar, o texto exibido
 * volta a ser o da URL, não o da busca anterior.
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
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entries: [string, string][] = [];
    new FormData(event.currentTarget).forEach((value, name) => {
      if (typeof value === 'string') entries.push([name, value]);
    });
    const href = buildSearchHref(action, entries);
    startTransition(() => {
      router.push(href);
    });
  }

  return (
    <form
      method="get"
      action={action}
      role="search"
      aria-busy={pending || undefined}
      className={className}
      onSubmit={onSubmit}
    >
      {children}
      <button
        type="submit"
        disabled={pending}
        aria-busy={pending || undefined}
        className={submitClassName}
      >
        {pending ? 'Buscando…' : 'Buscar'}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {pending ? 'Buscando…' : ''}
      </span>
    </form>
  );
}
