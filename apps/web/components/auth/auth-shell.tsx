import type { ReactNode } from 'react';
import { Brand, BrandMark } from '../ui/brand';

/** Telas públicas: painel petróleo com a marca; formulário à direita (empilha no celular). */
export function AuthShell({
  title,
  intro,
  children,
  footer,
}: {
  title: string;
  intro?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <aside className="relative overflow-hidden bg-petroleo px-6 py-5 text-white lg:flex lg:flex-col lg:px-12 lg:py-12">
        <Brand tone="claro" />
        <div className="relative z-10 mt-auto hidden max-w-sm lg:block">
          <p className="text-[2.1rem] leading-[1.12] font-semibold">
            Clientes que pararam de responder ainda são clientes.
          </p>
          <p className="mt-5 max-w-xs text-white/75">
            A CactivIA reconstrói o histórico de cada relacionamento e retoma a conversa de onde ela
            parou.
          </p>
        </div>
        <BrandMark
          accent={false}
          className="pointer-events-none absolute -top-16 -right-28 hidden h-[30rem] w-[30rem] text-white/[0.06] lg:block"
        />
      </aside>
      <main className="flex items-start justify-center px-5 py-10 sm:items-center lg:px-16">
        <div className="w-full max-w-[26rem]">
          <h1 className="text-[1.8rem] leading-tight font-bold">{title}</h1>
          {intro ? <div className="mt-2 text-tinta-suave">{intro}</div> : null}
          <div className="mt-8">{children}</div>
          {footer ? (
            <div className="mt-8 border-t border-linha pt-5 text-[0.95rem] text-tinta-suave">
              {footer}
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
}
