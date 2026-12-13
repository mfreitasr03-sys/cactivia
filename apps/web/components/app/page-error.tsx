'use client';

import { Alert } from '../ui/alert';
import { Button } from '../ui/button';
import { PendingLink } from './pending-link';

/**
 * Erro de segmento recuperável sem recarregar a página inteira:
 * tentar de novo (reset do boundary) ou voltar ao início. Nenhum
 * detalhe interno é exibido.
 */
export function PageError({ reset }: { reset: () => void }) {
  return (
    <main className="mx-auto max-w-xl space-y-4 px-5 py-10">
      <Alert tone="erro">Não foi possível carregar esta página agora.</Alert>
      <div className="flex flex-wrap gap-3">
        <Button onClick={reset}>Tentar novamente</Button>
        <PendingLink
          href="/"
          className="inline-flex min-h-12 items-center font-semibold text-petroleo hover:underline"
        >
          Ir para o início
        </PendingLink>
      </div>
    </main>
  );
}
