/**
 * Esqueleto de carregamento dentro da casca: cabeçalho e navegação
 * inferior desenhados como na tela real, para a troca de tela não
 * fazer a navegação sumir nem saltar o layout enquanto o servidor
 * responde. É só forma (aria-hidden) + aviso textual para leitor de
 * tela; nenhum dado é afirmado.
 */
export function PageSkeleton({ shell = true }: { shell?: boolean }) {
  return (
    <div aria-busy="true" className="min-h-dvh">
      <p className="sr-only" role="status">
        Carregando…
      </p>
      <div aria-hidden="true">
        {shell ? (
          <>
            <div className="flex items-center gap-3 border-b border-linha bg-superficie px-4 py-2.5 lg:hidden">
              <span className="h-5 w-14 rounded-full bg-linha" />
              <span className="h-4 w-32 rounded-full bg-linha" />
              <span className="ml-auto h-12 w-12 rounded-full bg-linha" />
            </div>
            <nav className="fixed inset-x-0 bottom-0 z-10 border-t border-linha bg-superficie pb-[env(safe-area-inset-bottom)] lg:hidden">
              <div className="grid grid-cols-5">
                {[0, 1, 2, 3, 4].map((i) => (
                  <span key={i} className="flex min-h-14 items-center justify-center py-1.5">
                    <span className="h-10 w-12 rounded-full bg-linha/70" />
                  </span>
                ))}
              </div>
            </nav>
          </>
        ) : null}
        <main className="mx-auto max-w-5xl px-5 pt-6 pb-28 sm:pt-8 lg:py-10">
          <div className="h-9 w-56 max-w-full rounded-full bg-linha" />
          <div className="mt-3 h-4 w-80 max-w-full rounded-full bg-linha/70" />
          <div className="mt-8 grid gap-5">
            <div className="h-44 rounded-[var(--radius-painel)] border border-linha bg-superficie" />
            <div className="grid grid-cols-3 gap-3">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="h-24 rounded-[var(--radius-tile)] border border-linha bg-superficie"
                />
              ))}
            </div>
            <div className="h-32 rounded-[var(--radius-painel)] border border-linha bg-superficie" />
          </div>
        </main>
      </div>
    </div>
  );
}
